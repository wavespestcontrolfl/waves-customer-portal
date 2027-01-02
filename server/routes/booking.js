const { NOT_A_ROUTE_STOP_STATUSES } = require('../services/stops-ahead');
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const router = express.Router();
const { startCustomerRainRank, withDisplayTier, rainTierDiff } = require('../services/scheduling/customer-rain-rank');
const { ROUTE_FACTS, DRIVE_KNOWN, driveKnown, routeFacts } = require('../services/scheduling/customer-drive-limit');
const db = require('../models/db');
const { isAssignable, assertAssignableTechnician, loadTechShifts, shiftBounds, shiftExcluding } = require('../services/technician-eligibility');
const { promoteCustomerOnBooking } = require('../services/customer-stages');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const {
  estimateBelongsToCustomerAccount,
  loadEstimateOwnershipSnapshots,
  estimateOwnershipCustomerIds,
  lockCustomerAccountRows,
  estimateOwnershipMatchesLockedRows,
  validateEstimateOwnershipUnderLock,
} = require('../services/customer-account-ownership');
const logger = require('../services/logger');
const { attributionWithSourceEvidence } = require('../services/lead-source-evidence');
const { bookPreferredTimeLive } = require('../config/feature-gates');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const { noStore } = require('../middleware/no-store');
const { unauthenticatedAuthLimitKey } = require('../middleware/rate-limit-key');
const {
  validatePreferredTimeRequest,
  recordPreferredTimeRequest,
  hasRecentPreferredTimeRequest,
  closeBookedPreferredLeads,
  dropSupersededPreferredFunnelRows,
} = require('../services/booking-preferred-time');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { BLOCK_RANK_SCORE, BLOCK_RANK_POS } = require('../services/scheduling/block-rank');
const { capacityEnabled, applySchedulingPolicy, placementFitsShift } = require('../services/scheduling/policy');
const { resolveZoneRouteDaySlug } = require('../services/scheduling/zone-route-days');
const { leadBookingZone } = require('../services/slot-zone');
const { travelGapEnabled, customerFacingBufferMinutes, requiredGapMinutes, effectiveEndMinutes } = require('../services/scheduling/travel-gap');
const { expectedMinutesForServices } = require('../services/scheduling/expected-service-minutes');
const { loadPackingAnchors } = require('../services/scheduling/packing-geometry');
const { capExpectedMinutesWithRamp } = require('../services/scheduling/tech-ramp');
const { createRouteDays } = require('../services/scheduling/route-days');
const { pickerRouteOffersOn } = require('../services/scheduling/picker-route-offers');

// Series-creator owner-move guard (Codex #4716 r3 P1): shared by every
// post-commit recurring-series creator in this file (the quarterly pest
// follow-up seeding and activateWizardSeries's wizard-plan activation).
// customer-dedupe.js's executeMerge takes the SAME customer -> parent-row
// lock order these creators do, but as a SEPARATE transaction — a merge
// can commit for the booking's customer between the booking's own
// transaction (nothing else could touch that customer yet) and one of
// these follow-up transactions. The follow-up then locks the
// scheduled_services row by id, which still succeeds even though the
// merge already repointed its customer_id to the winner: without this
// check the creator would build the duplicate-series guard, the draft-
// owner check, and every seeded child off the RETIRED loser id instead of
// the row's real, current owner.
class SeriesOwnerMovedError extends Error {
  constructor(newCustomerId, parentRow) {
    super(`series parent owner moved to customer ${newCustomerId}`);
    this.code = 'SERIES_OWNER_MOVED';
    this.newCustomerId = newCustomerId;
    this.parentRow = parentRow;
  }
}

// Re-reads the scheduled_services parent row FOR UPDATE and confirms it
// still belongs to `expectedCustomerId`. Callers take it AFTER already
// locking that customer's row (the customer -> parent-row order every
// creator here and executeMerge share), so a concurrent merge either
// already committed its repoint (caught here) or is still waiting behind
// this transaction's own customer lock (nothing to catch yet — the merge
// cannot proceed until this transaction finishes). A mismatch throws
// SeriesOwnerMovedError carrying the row's CURRENT owner; a missing row
// (deleted by the merge) returns null for the caller to handle the way it
// already handles a vanished parent.
async function lockAndVerifySeriesParentOwner(trx, { parentId, expectedCustomerId, columns = '*' }) {
  const row = await trx('scheduled_services').where({ id: parentId }).forUpdate().first(columns);
  if (row && String(row.customer_id) !== String(expectedCustomerId)) {
    throw new SeriesOwnerMovedError(row.customer_id, row);
  }
  return row;
}

// Runs a series-creating transaction, retrying the WHOLE thing (never just
// re-locking a second customer mid-transaction, which would invert the
// customer -> parent-row lock order against the merge) when
// lockAndVerifySeriesParentOwner reports the parent's owner moved. Capped
// at `maxRetries` so a pathological repeat-merge fails loudly instead of
// looping forever. `onOwnerChange` lets the caller update the customer id
// its OWN transaction body closes over (this file's `custId`) before the
// retry runs, so every helper the body already calls — the comms lock,
// the duplicate-series guard, the draft-owner check, notification bodies
// — is re-derived against the new owner without threading a parameter
// through each one individually.
async function runSeriesTxWithOwnerRetry(db, txBody, { maxRetries = 2, onOwnerChange } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await db.transaction(txBody);
    } catch (err) {
      if (err instanceof SeriesOwnerMovedError && attempt < maxRetries) {
        attempt += 1;
        logger.warn(`[booking:confirm] series parent owner moved (merge) — retrying under customer ${err.newCustomerId} (attempt ${attempt}/${maxRetries})`);
        if (onOwnerChange) onOwnerChange(err.newCustomerId, err.parentRow);
        continue;
      }
      throw err;
    }
  }
}

// Funnel key -> catalog identity for the expected-minutes credit lookup
// below (Codex r3 P2). An ordinary /book funnel key only ever carries a
// broad display label ('Pest Control', 'Lawn Care') — catalog rows are
// cadence-specific ('Quarterly Pest Control Service', 'Bi-Monthly Lawn Care
// Service'), so looking the label up as services.name (or as a service_key)
// never matched and every /book credit silently degraded to the full
// window (zero padding). services.category is a real catalog key field
// whose CHECK-constrained vocabulary (server/models/migrations/
// 20260401000105_service_library.js) is exactly this funnel's vocabulary —
// pest_control / lawn_care / mosquito / termite / rodent / tree_shrub — so
// it resolves a family-level credit (expected-service-minutes.js averages
// every catalog row in that category) without string-matching a display
// label. bora_care is the one funnel key with its OWN exact catalog
// service_key ('bora_care', 20260808080000_estimate_gap_catalog_rows.js) —
// an exact key match wins over the coarser category average.
const SERVICE_BOOKING_POLICY = require('../services/scheduling/service-booking-policy');
const BOOKING_FUNNEL_SERVICE_CATALOG_KEYS = { bora_care: 'bora_care', ...SERVICE_BOOKING_POLICY.UNLOCKED_FUNNEL_CATALOG_KEYS };
const BOOKING_FUNNEL_SERVICE_CATEGORIES = {
  pest_control: 'pest_control',
  lawn_care: 'lawn_care',
  mosquito: 'mosquito',
  tree_shrub: 'tree_shrub',
  termite: 'termite',
  rodent: 'rodent',
  bora_care: 'termite', // catalog service_key 'bora_care' carries category 'termite'
  ...SERVICE_BOOKING_POLICY.UNLOCKED_FUNNEL_CATEGORIES,
};
// The service line of a funnel key whose catalog category cannot say it. The /book rodent option
// saves a general "Rodent Control" visit: the first look at a rodent problem (the booking-link text
// sends a rodent inspection here too, sms-book-funnel-map.js). That visit is on the exclusion line
// with the rodent inspection (owner 2026-11-21: the owner does the first visit and the inspection,
// the second technician traps), the same line its saved name reads
// (auto-dispatch/service-category.js), so the offer and the saved visit agree.
const BOOKING_FUNNEL_SERVICE_LINES = Object.freeze({ rodent: 'exclusion', rodent_inspection: 'exclusion', rodent_dead_animal_removal: 'exclusion', wdo_inspection: 'termite' });

// The booking's own expected-minutes credit (owner ruling 2026-09-23) for
// a funnel serviceKey ('pest_control', 'pest_control+lawn_care', …): every
// member's catalog credit summed, clamped to the advertised window. Resolved
// ONCE per request and threaded through the finder, the offer-side mirror
// and the commit probe so all three measure the same gap (Codex r2 P2).
// Gate off → the window length (zero padding, legacy gap).
// `serviceIdentity` (Codex r5 P2 #5): an EXISTING scheduled_services row's
// own catalog identity ({ catalogServiceKey: service_key_snapshot,
// serviceType: service_type }) for a caller that has a real visit to
// revalidate against (reschedule-public.js, voice-agent revalidateSlot) but
// no funnel selection to normalize — a cadence-specific catalog name/key
// ('Quarterly Pest Control Service') never matches the 7-key funnel
// vocabulary normalizeBookingServiceKeys checks, so passing it AS serviceKey
// silently degrades to the no-credit legacy gap. Tried only when serviceKey
// resolves to no funnel key, so every existing funnel caller is unaffected.
async function bookingExpectedMinutes(conn, serviceKey, durationMinutes, serviceIdentity = null, preferServiceIdentity = false) {
  if (!travelGapEnabled()) return durationMinutes;
  const keys = preferServiceIdentity && serviceIdentity ? [] : normalizeBookingServiceKeys(serviceKey);
  if (keys.length) {
    const services = keys.map((key) => ({
      catalogServiceKey: BOOKING_FUNNEL_SERVICE_CATALOG_KEYS[key] || null,
      category: BOOKING_FUNNEL_SERVICE_CATEGORIES[key] || null,
      label: BOOKING_FUNNEL_SERVICE_LABELS[key] || key,
    }));
    // A funnel selection is the visit a customer is booking now (offer and
    // confirm both land here): the new-visit planning minutes apply.
    return expectedMinutesForServices(conn, services, durationMinutes, { newVisit: true });
  }
  if (serviceIdentity && (serviceIdentity.catalogServiceKey || serviceIdentity.serviceType)) {
    return expectedMinutesForServices(conn, [{
      catalogServiceKey: serviceIdentity.catalogServiceKey || null,
      label: serviceIdentity.serviceType || null,
    }], durationMinutes);
  }
  return durationMinutes;
}
const {
  fallbackCenterZoneName, funnelOfferPool, offerFunnelView, dropOtherTruckDays, funnelOn,
} = require('../services/scheduling/zone-day-funnel');
const {
  CUSTOMER_HOUR_GRID, pastCustomerLastStart, customerWindowAdmits, refreshCustomerBookingWindowConfig,
} = require('../services/scheduling/customer-windows');
const { violatesSelfServeNotice } = require('../services/scheduling/self-serve-notice');
const {
  travelGapArrivalGraceMinutes, travelGapAdmission, slotNeedsArrivalGrace,
  dropUngraced, tagGracedCandidate, candidateSlotKey, dedupeBestByStart,
} = require('../services/scheduling/travel-gap');
const { bookCapacityCommitLive, bookArrivalGraceLive } = require('../config/feature-gates');
const { multiTechConfirmLive } = require('../config/feature-gates');
const {
  bookArrivalGraceMinutes, delayWithinGrace, bookGapAdmits, bookClashesWaivable,
} = require('../services/scheduling/book-arrival-grace');
const { etDateString, addETDays, addETBusinessDays, addETDaysAtWallClock, validCalendarDate } = require('../utils/datetime-et');
const { applyContactNormalization } = require('../utils/intake-normalize');
const { normalizeUnitLine, unitLineValueKey, splitStreetLineUnit, parseRawAddress } = require('../utils/address-normalizer');
const {
  mintSlotOfferField,
  verifySlotOfferField,
  isRealCalendarDate,
  bookOfferPolicy,
  MAKE_ROOM_OFFER_POLICY,
  slotOfferFieldGrace,
  generateConfirmationCode,
} = require('../utils/slot-offer-token');
const RecurringAppointmentSeeder = require('../services/recurring-appointment-seeder');
const {
  isOneTimeBookingSource,
} = require('../services/self-booking-plan-sync');

// Canonical reader for whether a /book self-serve offer may be minted (and
// later confirmed) with mid-route insertion (owner 2026-09-28, PR #5231
// round 2): capacityPlacement is worth passing only when createSelfBooking
// will actually prepare, verify and persist the traffic-certified route
// order for it (GATE_BOOK_CAPACITY_COMMIT) AND the whole-route capacity
// model is live at all (GATE_SCHEDULING_CAPACITY) — re-running placement
// only makes sense once the offer itself came from that model. Mirrors the
// existing `technician_id && bookCapacityCommitLive() && capacityEnabled()`
// condition createSelfBooking's own preparedCapacity gate already uses
// (unchanged here — it also needs technician_id, which this reader has no
// opinion on). Named rather than repeated inline: five offer builders and
// the commit-time signature check below all read it.
function bookInsertionOffersLive() {
  return bookCapacityCommitLive() && capacityEnabled();
}

// Whether /book's offer-side occupancy mirror keeps only rows that are unassigned or on the
// slot's own technician: capacity mode always (the gate off or on), hour mode when
// GATE_MULTI_TECH_CONFIRM is on (occupancy.js techScopedConfirmActive, owner 2026-10-30).
// Named rather than inline so the offer builder's own branching count stays flat.
function offerScopedByTechnician() {
  return capacityEnabled() || multiTechConfirmLive();
}

// Canonical reader for whether /book offers (and their commit) run under the
// online-booking arrival grace (owner-approved 2026-09-29,
// GATE_BOOK_ARRIVAL_GRACE): the gate AND mid-route insertion live — grace is
// judged by the whole-route arrival simulation and enforced at commit by
// createSelfBooking's verifyArrivalCapacity, both of which only exist under
// bookInsertionOffersLive(). The offer builder additionally requires its
// caller to pass `bookArrivalGrace: true` (only the redeemable /book surfaces do
// — never the phone agent or public reschedule) and `capacityPlacement`.
function bookArrivalGraceOffersLive() {
  // Insertion first: a build/commit with mid-route insertion off never reaches
  // the gate read at all.
  return bookInsertionOffersLive() && bookArrivalGraceLive();
}

// The signed-offer policy the /confirm verifier expects. The gate and the
// capacity mode are read LIVE (a flip of either between mint and confirm fails
// the HMAC, in either direction) but the grace itself is NOT: the offer's own
// slot_sig field claims the exact grace it was minted under (`<exp>.<grace>.
// <sig>`, or `<exp>.<sig>` for 0), and the HMAC then authenticates that claim
// — the verifier signs over the claimed grace AND this policy tag, so a forged
// shape fails. Re-reading the env here would invalidate every in-flight offer
// whenever SELF_SERVE_ARRIVAL_GRACE_MINUTES crosses zero (Codex r4 P2): a
// graced offer would fail once the value became 0 and a strict one once it
// became positive. Grace 0 keeps the plain insertion tag and wire shape
// (byte-identical to gate off, the round-3 invariant), so a strict offer needs
// no grace state at all. Mirrors buildBookingAvailability's per-slot
// offerPolicyFor.
function bookOfferPolicyLive(slotSig) {
  const graceLive = bookArrivalGraceOffersLive() && slotOfferFieldGrace(slotSig) > 0;
  return bookOfferPolicy({ insertion: bookInsertionOffersLive(), graceLive });
}

function cleanBookingServiceLabel(value) {
  const label = String(value || '').trim().replace(/\s+/g, ' ');
  return label ? label.slice(0, 120) : null;
}

// Shared geocoder (same approach as admin-schedule-find-time.js)
async function geocodeAddress(address) {
  const key = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key) throw new Error('No Google Maps API key configured');
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${key}`;
  const resp = await fetch(url);
  const data = await resp.json();
  if (data.status !== 'OK' || !data.results?.length) {
    throw new Error(`Geocode failed: ${data.status}`);
  }
  const loc = data.results[0].geometry.location;
  return { lat: loc.lat, lng: loc.lng };
}

function timeToMin(t) {
  if (!t) return 0;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + (m || 0);
}

function minToTime12(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}`;
}

function ceilToGrid(min, gridMinutes = 15) {
  return Math.ceil(min / gridMinutes) * gridMinutes;
}

function cleanBookingStart(rawStartMin, slot, dayStartMin, gridMinutes = 15) {
  if (!slot?.insertion?.after_stop_id && rawStartMin < dayStartMin + gridMinutes) {
    return dayStartMin;
  }
  return ceilToGrid(rawStartMin, gridMinutes);
}

function isWholeHour(min) {
  return min % 60 === 0;
}

function proximityReason(detourMin) {
  if (detourMin <= 2) return 'We have a tech right around the corner';
  if (detourMin <= 7) return 'A tech will be working nearby';
  if (detourMin <= 15) return 'A tech will be in your area';
  return 'Available time slot';
}

function dateLabels(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return {
    dayOfWeek: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/New_York' }),
    dayNum: day,
    month: d.toLocaleDateString('en-US', { month: 'short', timeZone: 'America/New_York' }),
    fullDate: d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York' }),
  };
}

const EXACT_START = Symbol('exactStart');

function blockRankFields(slot, startMin) {
  if (!slot || timeToMin(slot.start_time) !== startMin) return {};
  return {
    [EXACT_START]: true,
    ...(slot[BLOCK_RANK_SCORE] != null ? { [BLOCK_RANK_SCORE]: slot[BLOCK_RANK_SCORE], [BLOCK_RANK_POS]: slot[BLOCK_RANK_POS] ?? 0 } : {}),
  };
}

function keepsClaimedSlot(existing, reserviceRankActive, slot, startMin) {
  if (!existing || reserviceRankActive) return false;
  // A fanned-out packed endpoint must not block the exact-start slot for the
  // SAME technician (which carries its own S1 block rank) from claiming this hour.
  if (!existing[EXACT_START] && String(existing.technician_id) === String(slot?.technician?.id)
    && timeToMin(slot?.start_time) === startMin && slot?.[BLOCK_RANK_SCORE] != null) return false;
  return true;
}

function compareRankedSlots(a, b) {
  // Rain fit first (customer-rain-rank.js).
  const rain = rainTierDiff(a, b);
  if (rain !== 0) return rain;
  const scoreA = a[BLOCK_RANK_SCORE] ?? a.score ?? a.rank ?? 999999;
  const scoreB = b[BLOCK_RANK_SCORE] ?? b.score ?? b.rank ?? 999999;
  if (scoreA !== scoreB) return scoreA - scoreB;
  const dateCmp = String(a.date).localeCompare(String(b.date));
  if (dateCmp !== 0) return dateCmp;
  const posDiff = (a[BLOCK_RANK_POS] ?? 0) - (b[BLOCK_RANK_POS] ?? 0);
  if (posDiff !== 0) return posDiff;
  // Idle minutes created by placing THIS candidate here (0 for a packed
  // position — see addCandidate) before start_time, so a score tie between
  // a packed candidate and a hole-making one never lets the earlier clock
  // time win on that basis alone (owner bug report 2026-09-23).
  const idleA = a.idle_minutes ?? 0;
  const idleB = b.idle_minutes ?? 0;
  if (idleA !== idleB) return idleA - idleB;
  return String(a.start_time).localeCompare(String(b.start_time));
}

// The curated "best times": at most `count` picks, one per date. Every caller
// keeps the default 4 (the phone agent's relay assumes at most 4) except the
// customer reschedule page for a visit waiting for the customer's pick, which
// asks for 6 (Quick Move customer pick, reschedule-public.js pickSlotCount).
function curateSlots(candidates, today, count = 4) {
  const sorted = [...candidates].sort(compareRankedSlots);
  const picks = [];
  const pickedDates = new Set();

  for (const slot of sorted) {
    if (pickedDates.has(slot.date)) continue;
    picks.push(slot);
    pickedDates.add(slot.date);
    if (picks.length === count) break;
  }

  const isWet = (s) => (s.rain_tier ?? 0) >= 2;
  const replaceWorstWith = (replacement) => {
    if (!replacement || picks.length === 0) return;
    let worstIndex = 0;
    for (let i = 1; i < picks.length; i++) {
      if (compareRankedSlots(picks[worstIndex], picks[i]) < 0) worstIndex = i;
    }
    if (isWet(replacement) && !isWet(picks[worstIndex])) return;
    const remainingDates = new Set(picks.map((s, i) => (i === worstIndex ? null : s.date)).filter(Boolean));
    if (remainingDates.has(replacement.date)) return;
    picks[worstIndex] = replacement;
  };

  if (picks.length === count) {
    const allAm = picks.every(s => timeToMin(s.start_time) < 12 * 60);
    const allPm = picks.every(s => timeToMin(s.start_time) >= 13 * 60);
    if (allAm || allPm) {
      // Business wants a choice across the day, even if route score alone clusters the top picks.
      // Prefer a non-wet opposite-half slot whenever one exists so wet hours never displace dry cards.
      const matchHalf = allAm
        ? (s) => timeToMin(s.start_time) >= 13 * 60
        : (s) => timeToMin(s.start_time) < 12 * 60;
      const missingHalf = sorted.find(s => !isWet(s) && matchHalf(s)) || sorted.find(matchHalf);
      replaceWorstWith(missingHalf);
    }
  }

  const soonStart = etDateString(today);
  const soonEnd = etDateString(addETDays(today, 3));
  const hasSoonCandidate = sorted.some(s => s.date >= soonStart && s.date <= soonEnd);
  const hasSoonPick = picks.some(s => s.date >= soonStart && s.date <= soonEnd);
  if (hasSoonCandidate && !hasSoonPick) {
    const soonPick = sorted.find(s => s.date >= soonStart && s.date <= soonEnd);
    replaceWorstWith(soonPick);
  }

  return picks.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time).localeCompare(String(b.start_time)));
}

// Re-service ranking profile (owner ruling 2026-09-24: "prefer new customers
// over existing — new-customer bookings get first pick of open time;
// re-service/callback pickers rank after").
// Values are minutes-equivalent, the same units as compareRankedSlots'
// `score` (detour minutes + 0.5/day-out — scheduling/find-time.js), so they
// combine with it directly.
//
// An empty tech-day (no stops yet) is exactly the room a brand-new customer
// at an unproven address needs — nothing to anchor a route estimate
// against. 240 minutes (4 hours) comfortably exceeds any single day's
// realistic detour/days-out spread, so an empty day only wins when nothing
// packed is feasible anywhere in range.
const RESERVICE_EMPTY_DAY_PENALTY_MINUTES = 240;
// idle_minutes (idleMinutesAgainst) already measures the hole a candidate
// leaves against its neighbours. Weight it below 1:1 against detour so a
// slot that saves a little drive time but opens a big hole still loses to a
// tightly packed one, without letting idle alone override a much
// better-routed candidate.
const RESERVICE_IDLE_WEIGHT = 0.5;
// No re-service SLA is enforced anywhere in code — the only reference is a
// "5-business-day callback protocol" comment (routes/booking.js). Used only
// as this ranking guard's horizon, never as a commitment the engine keeps.
const RESERVICE_LATENCY_BUSINESS_DAYS = 5;

function reserviceAdjustedScore(candidate) {
  const base = candidate.score ?? candidate.rank ?? 999999;
  const emptyDayPenalty = (candidate.stops_that_day || 0) === 0 ? RESERVICE_EMPTY_DAY_PENALTY_MINUTES : 0;
  const idlePenalty = (candidate.idle_minutes || 0) * RESERVICE_IDLE_WEIGHT;
  return base + emptyDayPenalty + idlePenalty;
}

// Whether `candidate` should displace `existing` for the SAME (date,start)
// key in the re-service profile's per-start technician dedupe (claimSlot).
// A packed (non-empty-day) candidate wins CATEGORICALLY over an empty-day
// one — never by comparing raw adjusted-score numbers across the category
// boundary, which the 240-minute empty-day penalty is large but finite:
// a packed candidate with a bad enough detour (e.g. 300+ minutes) could
// otherwise numerically outscore an empty-day candidate with a great one
// (241), letting the empty day win the dedupe despite the categorical rule
// (pre-push audit r3 P2 on #4926). Adjusted score only breaks ties WITHIN
// the same category. Existing wins an exact tie (first claim keeps it),
// matching claimSlot's own pre-existing convention.
function reserviceCandidateOutranks(candidate, existing) {
  const candidateEmpty = (candidate.stops_that_day || 0) === 0;
  const existingEmpty = (existing.stops_that_day || 0) === 0;
  if (candidateEmpty !== existingEmpty) return existingEmpty;
  return reserviceAdjustedScore(candidate) < reserviceAdjustedScore(existing);
}

// Service-line map LIVE (GATE_SERVICE_LINE_MAP=live): the offer ranking for
// `serviceLines` (jobs or capability categories), or null (today's offers). A plain
// function so the gate/empty/failure branches stay out of buildBookingAvailability.
// Fail-open: an unreadable map is logged and offers what today's code offers.
// `strict` (a caller that counts openings, availabilityForPin `verifiedOnly`) throws
// instead, and so does an unreadable territory under it (lineOfferRanking `strict`).
// `place` ({ lat, lng }: the address being booked) lets GATE_TERRITORY_ROUTING pick the territory's technician.
async function loadLineOfferRanking(serviceLines, place = null, { strict = false } = {}) {
  if (!Array.isArray(serviceLines) || !serviceLines.length) return null;
  try {
    return await require('../services/scheduling/line-technician').lineOfferRanking(db, { lines: serviceLines, place, strict });
  } catch (err) {
    if (strict) throw new Error(`line map unread: ${err.message}`);
    logger.warn(`[booking] line map offer ranking unavailable: ${err.message}`);
    return null;
  }
}

// The find-time slots a line ranking keeps, lower rank first. Array#sort is stable,
// so find-time's score order holds inside one rank. Without a ranking: `slots` itself.
function orderByLineRank(slots, ranking) {
  if (!ranking) return slots;
  return slots
    .map((slot) => ({ slot, rank: ranking.rankOf(slot.technician && slot.technician.id) }))
    .filter((entry) => entry.rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.slot);
}

// A slot's line rank: 0 when no ranking is in play (every claim then ties, as today).
function lineRankOf(ranking, slot) {
  return ranking ? ranking.rankOf(slot.technician.id) : 0;
}

// Whether `candidate` (line rank `rank`) takes a date+start `existing` (rank
// `heldRank`) already holds: a lower line rank always, a higher one never, a
// tie by the re-service profile's own rule (first claim keeps it otherwise).
function claimDisplaces(candidate, existing, rank, heldRank) {
  if (rank !== heldRank) return rank < heldRank;
  if (!existing[EXACT_START] && candidate[EXACT_START] && candidate[BLOCK_RANK_SCORE] != null
    && String(candidate.technician_id) === String(existing.technician_id)) return true;
  return reserviceCandidateOutranks(candidate, existing);
}

// Whether the re-service rank profile applies (`rankProfile === 'reservice'`).
// A plain function so every top-level call site is a single non-branching
// assignment — keeps the branch itself out of buildBookingAvailability's own
// complexity count (origin/main parity, Codex r2 P2 on #4926).
function reserviceRankIsActive(rankProfile) {
  return rankProfile === 'reservice';
}

// Effective stops_that_day for the re-service ranking penalty ONLY (never
// the packed-ends fan-out above, which reads slot.stops_that_day directly
// and is unaffected). Two independent corrections over the raw find-time
// value (fit.arrivals.length - 1, find-time.js — the SELECTED technician's
// own assigned stops only), both from Codex rounds on #4926:
//
// 1. An unassigned committed visit is a real fixed blocker on every
//    technician's route (find-time.js's capacityGapNeighbours) but never
//    appears in fit.arrivals, so a tech-day whose sole visit is unassigned
//    reads as empty and would wrongly eat the 240-minute penalty.
// 2. Under GATE_SCHEDULING_CAPACITY, find-time's fit.arrivals ALSO counts
//    this same technician's own live estimate holds (no customer yet) as
//    real arrivals — a hold-only day is not a committed day and must not
//    dodge the penalty either (pre-push audit r2 P1).
//
// occupiedByDate is GLOBAL (every technician + unassigned + live holds —
// scheduling/occupancy.js's listOccupiedWindows, already loaded above for
// the overlap/idle checks) and reflects genuine committed visits with holds
// flagged separately, so once it is available it is the ONLY source of
// truth here — the raw find-time count is never consulted, only the
// occupancy rows scoped to THIS technician (or unassigned), excluding
// holds. Raw stops_that_day is a last-resort fallback for when the
// occupancy fetch itself failed (occupiedByDate null, soft-degrade above).
function reserviceStopsThatDay(occupiedByDate, date, rawStopsThatDay, technicianId) {
  if (!occupiedByDate) return rawStopsThatDay || 0;
  const rows = occupiedByDate.get(date) || [];
  const committed = rows.filter((row) => (row.technician_id == null || row.technician_id === technicianId) && !row.hold);
  return committed.length > 0 ? 1 : 0;
}

// The ET calendar date that is `businessDays` business days (Mon-Fri) after
// `today` — the re-service latency guard's horizon. Thin wrapper over the
// shared addETBusinessDays (server/utils/datetime-et.js, also used by
// routes/stripe-webhook.js's ACH "expected to clear" date) — this module
// needs the calendar-date STRING to compare against candidates' `.date`.
function businessDayHorizonEnd(today, businessDays) {
  return etDateString(addETBusinessDays(today, businessDays));
}

// A slot reads "nearby" the SAME way the day-list stamps it (see the
// daySlots map below) — detour_minutes is identical on both the day-list
// row and this curated one (same source candidate), so this is exactly the
// value client/src/components/booking/SchedulePicker.jsx's PickerBestTimes
// reads off its matched panel row.
function isReserviceNearbySlot(slot) {
  return slot.detour_minutes != null && slot.detour_minutes <= NEARBY_DETOUR_MINUTES;
}

// Dedicated, PURE curation for the re-service rank profile — replaces
// routing this profile through the shared curateSlots (Codex r2, #4926: the
// legacy AM/PM diversity swap could pull an empty day back into the strip
// after the empty-day penalty had already excluded it, and mutating shared
// candidate.rank/score fields leaked into unrelated is_best_fit
// computations). Works entirely on COPIES — the source `candidates` objects
// (also used for the day grid / is_best_fit) are never touched.
//
// Ordering inside the re-service strip: rain fit first (dry before unknown
// before wet), then packed days categorically before empty days (owner ruling
// 2026-09-24), then adjusted score and deterministic tie-breakers.
function compareReserviceCandidates(a, b) {
  const rain = rainTierDiff(a, b);
  if (rain !== 0) return rain;
  const emptyDiff = Number((a.stops_that_day || 0) === 0) - Number((b.stops_that_day || 0) === 0);
  if (emptyDiff !== 0) return emptyDiff;
  return a.adjustedScore - b.adjustedScore
    || String(a.date).localeCompare(String(b.date))
    || (a.idle_minutes ?? 0) - (b.idle_minutes ?? 0)
    || String(a.start_time).localeCompare(String(b.start_time));
}

// The picker shows at most 3 (client/src/components/booking/SchedulePicker.jsx's
// PickerBestTimes), so this returns at most 3, on distinct dates:
//   1. Sort by rain tier, then PACKED (non-empty-day) categorically before
//      empty-day, then ADJUSTED score (reserviceAdjustedScore). No AM/PM-style
//      diversity swap here, so an empty day can never displace a packed day of
//      the same rain tier.
//   2. Latency guard: if a within-horizon candidate exists and none of the
//      picks is within horizon, replace the worst pick with the best
//      within-horizon candidate (skipped if its date is already picked).
//   3. Assign STRIP-ONLY display ranks (1..N) on these copies, ordered the
//      way the client's own comparator prefers (rain tier, nearby desc, then
//      adjusted score) — purely cosmetic now: with at most 3 picks the client's
//      slice(0, 3) can never hide one, unlike the old up-to-4 shape.
function curateReserviceStrip(candidates, { latencyCutoffDate, nearbyFn }) {
  const sorted = candidates
    .map((c) => ({ ...c, adjustedScore: reserviceAdjustedScore(c) }))
    .sort(compareReserviceCandidates);

  const picks = [];
  const pickedDates = new Set();
  for (const c of sorted) {
    if (picks.length >= 3) break;
    if (pickedDates.has(c.date)) continue;
    picks.push(c);
    pickedDates.add(c.date);
  }

  if (latencyCutoffDate) {
    const hasHorizonCandidate = sorted.some((c) => c.date <= latencyCutoffDate);
    const hasHorizonPick = picks.some((c) => c.date <= latencyCutoffDate);
    if (hasHorizonCandidate && !hasHorizonPick && picks.length) {
      const bestInHorizon = sorted.find((c) => c.date <= latencyCutoffDate);
      let worstIndex = 0;
      for (let i = 1; i < picks.length; i++) {
        if (compareReserviceCandidates(picks[worstIndex], picks[i]) < 0) worstIndex = i;
      }
      const remainingDates = new Set(picks.map((c, i) => (i === worstIndex ? null : c.date)).filter(Boolean));
      const wetWouldDisplaceDry = (bestInHorizon.rain_tier ?? 0) >= 2 && (picks[worstIndex].rain_tier ?? 0) < 2;
      if (!wetWouldDisplaceDry && !remainingDates.has(bestInHorizon.date)) picks[worstIndex] = bestInHorizon;
    }
  }

  [...picks]
    .sort((a, b) => rainTierDiff(a, b) || (Number(nearbyFn(b)) - Number(nearbyFn(a))) || (a.adjustedScore - b.adjustedScore))
    .forEach((c, i) => { c.rank = i + 1; });

  return picks
    .map(({ adjustedScore, ...rest }) => rest)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time).localeCompare(String(b.start_time)));
}

// Everything the re-service rank profile does to buildBookingAvailability's
// output lives in this ONE call, so the host function itself carries none
// of the branching (origin/main complexity parity, Codex r2 P2 on #4926).
// `bestFitByDate` maps date -> the winning candidate's slot_sig (a stable,
// unique-per-candidate key — see addCandidate) for the days[] loop's
// is_best_fit flag, computed by ADJUSTED score when the profile is active
// and by the legacy `rank` field otherwise (byte-identical for every other
// caller — Codex r2 P2: is_best_fit must never come from a mutated rank,
// and with this profile candidate.rank is never mutated at all).
// `bestSlotCount` is curateSlots' opt-in count (undefined = its default 4); the
// re-service strip keeps its own at-most-3.
function applyReserviceProfile({ rankProfile, candidates, today, totalFeasible, bestSlotCount }) {
  const active = reserviceRankIsActive(rankProfile);
  const bestFitByDate = new Map();
  for (const candidate of candidates) {
    const scoreOf = active ? reserviceAdjustedScore(candidate) : (candidate.rank ?? Infinity);
    // The day's best fit follows the rain tier too (0 for every candidate
    // unless customer-rain-rank.js stamped it).
    const tier = candidate.rain_tier ?? 0;
    const current = bestFitByDate.get(candidate.date);
    if (!current || tier < current.tier || (tier === current.tier && scoreOf < current.score)) {
      bestFitByDate.set(candidate.date, { tier, score: scoreOf, slotSig: candidate.slot_sig });
    }
  }
  const bestFitSigByDate = new Map([...bestFitByDate].map(([date, best]) => [date, best.slotSig]));

  const slots = active
    ? curateReserviceStrip(candidates, {
      latencyCutoffDate: businessDayHorizonEnd(today, RESERVICE_LATENCY_BUSINESS_DAYS),
      nearbyFn: isReserviceNearbySlot,
    })
    : curateSlots(candidates, today, bestSlotCount);

  const diagnostics = { active, before: null, after: slots.map((s) => s.date) };
  if (rankProfile) {
    diagnostics.before = curateSlots(candidates, today).map((s) => s.date);
    logger.info(`[booking] availability rank_profile=${rankProfile} active=${active} total_feasible=${totalFeasible} before=${JSON.stringify(diagnostics.before)} after=${JSON.stringify(diagnostics.after)}`);
  }

  // Spread straight into buildBookingAvailability's return value ({} when
  // inactive). Building it here (a plain object, no branch in
  // buildBookingAvailability itself) keeps that function's own complexity
  // at origin/main parity.
  const rankProfileFields = active ? { rank_profile: 'reservice' } : {};

  return { slots, bestFitByDate: bestFitSigByDate, diagnostics, rankProfileFields };
}

function fallbackZoneCenter(city) {
  // Used only when no address/coords provided. Resolves via service_zones table.
  return db('service_zones').first().then(async () => {
    const zones = await db('service_zones').select('*');
    const hasCoords = (z) => z && z.center_lat && z.center_lng;
    // Deep-south cities keep the retained Port Charlotte row's CENTER even
    // though the consolidation moved their zone ownership to the Venice row
    // (whose cities scan would otherwise hand back Venice coords ~25mi
    // north) — see fallbackCenterZoneName in zone-day-funnel.js.
    const aliasName = fallbackCenterZoneName(city);
    const aliased = aliasName
      ? zones.find(z => String(z.zone_name || '').trim().toLowerCase() === aliasName)
      : null;
    const match = hasCoords(aliased)
      ? aliased
      : zones.find(z => (z.cities || []).some(c => c.toLowerCase() === (city || '').toLowerCase()));
    if (hasCoords(match)) {
      return { lat: parseFloat(match.center_lat), lng: parseFloat(match.center_lng), zone: match };
    }
    return null;
  });
}

const ADDRESS_SUFFIXES = {
  avenue: 'ave',
  boulevard: 'blvd',
  circle: 'cir',
  court: 'ct',
  cove: 'cv',
  drive: 'dr',
  lane: 'ln',
  parkway: 'pkwy',
  place: 'pl',
  road: 'rd',
  street: 'st',
  terrace: 'ter',
  terr: 'ter',
  trail: 'trl',
  way: 'wy',
};
const ADDRESS_SUFFIX_VARIANTS = Object.entries(ADDRESS_SUFFIXES).reduce((acc, [longForm, shortForm]) => {
  acc[longForm] = [longForm, shortForm];
  acc[shortForm] = [shortForm, longForm];
  return acc;
}, {});

function normalizeAddress(value) {
  return String(value || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/[.#]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(part => ADDRESS_SUFFIXES[part] || part)
    .join('');
}

function normalizeZip(value) {
  return String(value || '').replace(/\D/g, '').slice(0, 5);
}

function streetNumber(value) {
  return String(value || '').split(',')[0].trim().match(/^\d+/)?.[0] || '';
}

function streetNameTokens(value) {
  const token = String(value || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .find((part, index) => index > 0 && /[a-z]/.test(part)) || '';
  return [...new Set(ADDRESS_SUFFIX_VARIANTS[token] || [token])];
}

// The identity of a unit is its value, not its designator or notation —
// "Apt A", "#A", and "Unit A" are the same door (normalizeUnitLine strips
// '#'; unitLineValueKey drops a lone designator).
function unitValueKey(value) {
  return unitLineValueKey(normalizeUnitLine(value));
}

// Units only conflict when BOTH sides carry one — a blank side stays
// compatible, since most on-file addresses predate unit capture.
function unitsConflict(customerLine2, submittedUnit) {
  const a = unitValueKey(customerLine2);
  const b = unitValueKey(submittedUnit);
  return !!a && !!b && a !== b;
}

// A manual booking can enter the unit in BOTH fields ("123 Main St Apt 4" +
// unit "Apt 4"). When the inline unit value-matches the dedicated one, strip
// it from the street line so line1+line2 displays never repeat it. A
// DIFFERENT inline unit is left untouched — addressMatchesCustomer treats
// that as a conflict, never silent data loss. The duplicate may sit inline in
// the first comma segment or span one or more comma segments of its own
// ("123 Main St, Bldg 2, Apt 4, Sarasota") — grow the head one segment at a
// time and let the comma-aware splitter decide; the remaining tail
// (city/state) is preserved either way.
function stripInlineUnitFromLine(line, submittedUnit) {
  const submittedKey = unitValueKey(submittedUnit);
  if (!submittedKey) return line;
  const segments = String(line || '').split(',');
  for (let k = 0; k < segments.length; k += 1) {
    const split = splitStreetLineUnit(segments.slice(0, k + 1).join(','));
    if (split.unit && unitValueKey(split.unit) === submittedKey) {
      return [split.street, ...segments.slice(k + 1)].join(',');
    }
  }
  // A comma-free one-line address hides the duplicate mid-line behind its
  // city/state/zip tail ("123 Main St Apt A Sarasota FL 34236") — parse the
  // tail off, re-peel, and rebuild in comma form (street, city, state zip) so
  // the stored value keeps every part except the double-stored unit.
  const parsed = parseRawAddress(line || '');
  const tailSplit = parsed.line1 ? splitStreetLineUnit(parsed.line1) : { street: '', unit: '' };
  if (tailSplit.unit && unitValueKey(tailSplit.unit) === submittedKey) {
    const stateZip = [parsed.state, parsed.zip].filter(Boolean).join(' ');
    return [tailSplit.street, parsed.city, stateZip].filter(Boolean).join(', ');
  }
  return line;
}

// The unit a customer record carries: the dedicated column, or a legacy
// inline unit still living in address_line1.
function customerUnitOf(customer) {
  return customer?.address_line2 || splitStreetLineUnit(customer?.address_line1 || '').unit;
}

// Street + inline unit of a SUBMITTED line. splitStreetLineUnit only peels
// trailing units; a full one-line address ("123 Main St Apt A Sarasota FL
// 34236") hides the unit mid-line behind the city/state tail, so when the
// direct peel finds nothing, parse the tail off and re-peel. The re-parse is
// used only when it actually finds a unit — otherwise the direct split keeps
// its existing street semantics.
function submittedStreetAndUnit(line) {
  const direct = splitStreetLineUnit(line || '');
  if (direct.unit) return direct;
  const parsedLine1 = parseRawAddress(line || '').line1 || '';
  const reparsed = parsedLine1 ? splitStreetLineUnit(parsedLine1) : { street: '', unit: '' };
  return reparsed.unit ? reparsed : direct;
}

function submittedInlineUnit(line) {
  return submittedStreetAndUnit(line).unit;
}

// The dedicated unit field of a submission — trimmed, because a whitespace-only
// value is truthy and would otherwise mask an inline unit while normalizing to
// "no unit" in every comparison.
function submittedDedicatedUnit(newCustomer) {
  return String(newCustomer?.address_line2 || '').trim();
}

// A submitted unit that disagrees with the RESOLVED customer's on-file unit
// is a booking against the wrong door (Apt B posted against the Apt A
// record) — even on identity-proven paths that never ran the address match.
// The unit may arrive in the dedicated field OR inline in the street line
// (legacy/manual clients). Only same-street submissions count: a different
// street line is not a unit statement about this record.
function submittedUnitConflictsWithCustomer(customer, newCustomer) {
  // Tail-aware split: a one-line submitted address must yield both its
  // mid-line unit AND its bare street, or the street compare below could
  // never match the on-file record.
  const submitted = submittedStreetAndUnit(newCustomer?.address_line1);
  const submittedUnit = submittedDedicatedUnit(newCustomer) || submitted.unit;
  if (!submittedUnit) return false;
  const submittedStreet = normalizeAddress(submitted.street);
  const onFileStreet = normalizeAddress(splitStreetLineUnit(customer?.address_line1 || '').street);
  if (!submittedStreet || !onFileStreet || submittedStreet !== onFileStreet) return false;
  return unitsConflict(customerUnitOf(customer), submittedUnit);
}

// Unit to carry on the VISIT's own records when it can't be written to the
// customer row (unit writes are token-proven): the booker's submitted unit,
// only for a same-street submission against a record that has no unit of its
// own. Conflicting submissions never reach this — they 400 upstream.
function carriedVisitUnit(customer, newCustomer) {
  if (!newCustomer || customerUnitOf(customer)) return '';
  const submitted = submittedStreetAndUnit(newCustomer.address_line1);
  const submittedUnit = submittedDedicatedUnit(newCustomer) || submitted.unit;
  if (!submittedUnit) return '';
  const submittedStreet = normalizeAddress(submitted.street);
  const onFileStreet = normalizeAddress(splitStreetLineUnit(customer.address_line1 || '').street);
  if (!submittedStreet || submittedStreet !== onFileStreet) return '';
  return normalizeUnitLine(submittedUnit);
}

function addressMatchesCustomer(customer, address, zip, unit) {
  // Legacy records may still carry the unit inline in address_line1
  // ("123 Main St Apt A", empty address_line2) — split both sides so a
  // street-only + dedicated-unit submission still matches its own record.
  const submitted = splitStreetLineUnit(address);
  // A submission carrying TWO disagreeing units (inline in the street field
  // AND the dedicated box) is ambiguous — fail it rather than pick one.
  if (unitsConflict(submitted.unit, unit)) return false;
  const onFile = splitStreetLineUnit(customer?.address_line1);
  const lookupAddress = normalizeAddress(submitted.street);
  const customerAddress = normalizeAddress(onFile.street);
  if (!lookupAddress || !customerAddress || lookupAddress !== customerAddress) return false;
  // Same street is NOT the same household in a multi-unit building — a
  // submitted unit that disagrees with the one on file fails verification.
  if (unitsConflict(customerUnitOf(customer), unit || submitted.unit)) return false;
  const lookupZip = normalizeZip(zip);
  const customerZip = normalizeZip(customer?.zip);
  return !lookupZip || !customerZip || lookupZip === customerZip;
}

// Narrow same-street candidates by the submitted unit: exact unit matches
// win outright; only when none exists do blank-unit records stay compatible.
// Otherwise a street-only legacy row on the same street would destroy the
// uniqueness check and cost a returning customer their exact Apt match.
function narrowCandidatesByUnit(candidates, submittedUnit) {
  const compatible = candidates.filter((c) => !unitsConflict(customerUnitOf(c), submittedUnit));
  const submittedKey = unitValueKey(submittedUnit);
  if (!submittedKey) return compatible;
  const exact = compatible.filter((c) => unitValueKey(customerUnitOf(c)) === submittedKey);
  return exact.length ? exact : compatible;
}

async function findUniqueCustomerByAddress(address, city, zip, unit) {
  const submitted = splitStreetLineUnit(address);
  // Two disagreeing units in one submission is ambiguous — no match.
  if (unitsConflict(submitted.unit, unit)) return null;
  const normalizedAddress = normalizeAddress(submitted.street);
  if (!normalizedAddress) return null;
  const number = streetNumber(address);
  if (!number) return null;
  const streetTokens = streetNameTokens(address);
  if (!streetTokens.length || !streetTokens[0]) return null;

  const query = db('customers');

  query.where(function () {
    this.whereNull('deleted_at');
  });

  query.andWhere(function () {
    this.whereNull('active').orWhere('active', true);
  });

  query.andWhereRaw("split_part(trim(split_part(coalesce(address_line1, ''), ',', 1)), ' ', 1) = ?", [number]);
  query.andWhere(function () {
    for (const token of streetTokens) {
      this.orWhereRaw("lower(split_part(coalesce(address_line1, ''), ',', 1)) LIKE ?", [`%${token}%`]);
    }
  });

  const candidates = await query
    .select('id', 'first_name', 'last_name', 'email', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'phone')
    .limit(1000);

  const sameStreet = candidates.filter(
    (customer) => normalizeAddress(splitStreetLineUnit(customer.address_line1).street) === normalizedAddress
  );
  const matches = narrowCandidatesByUnit(sameStreet, unit || submitted.unit);
  const normalizedZip = normalizeZip(zip);
  const cityValue = String(city || '').trim().toLowerCase();
  if (normalizedZip || cityValue) {
    const zipMatches = normalizedZip ? matches.filter(customer => {
      const customerCity = String(customer.city || '').trim().toLowerCase();
      const customerZip = normalizeZip(customer.zip);
      if (customerZip !== normalizedZip) return false;
      const cityMatches = !cityValue || !customerCity || customerCity === cityValue;
      return cityMatches;
    }) : [];
    if (zipMatches.length === 1) return zipMatches[0];

    const cityOnlyMatches = matches.filter(customer => {
      const customerCity = String(customer.city || '').trim().toLowerCase();
      // Google/user ZIPs drift on a few LWR/Bradenton edges; only fall back after ZIP-exact matching fails.
      const exactCityMatch = cityValue && customerCity === cityValue;
      return exactCityMatch;
    });
    return cityOnlyMatches.length === 1 ? cityOnlyMatches[0] : null;
  }

  return matches.length === 1 ? matches[0] : null;
}

// A token-proven customer identifies an account, while the submitted address
// identifies the property row that availability and confirmation must share.
// This is the one account-property binding contract for both paths.
async function findAccountPropertyByAddress(customer, { address, zip, unit }, conn = db) {
  if (!customer || !address) return customer || null;
  if (addressMatchesCustomer(customer, address, zip, unit)) return customer;
  const accountId = customer.account_id || customer.id;
  const accountRows = await conn('customers')
    .where(function () {
      this.where('account_id', accountId).orWhere('id', accountId);
    })
    .whereNot('id', customer.id)
    .whereNull('deleted_at')
    .andWhere(function () {
      this.whereNull('active').orWhere('active', true);
    })
    .limit(25);
  return (accountRows || []).find(row => addressMatchesCustomer(row, address, zip, unit)) || null;
}

const { nanpNationalDigits, isValidNanpNumber } = require('../utils/phone');

function normalizeUsPhoneLast10(raw) {
  if (!isValidNanpNumber(raw)) return '';
  return nanpNationalDigits(raw) || '';
}

function consumedHandoffContactMatches(submitted, consumedCust) {
  const rawPhone = submitted?.phone ? String(submitted.phone).trim() : '';
  const submitted10 = normalizeUsPhoneLast10(rawPhone);
  if (rawPhone) {
    const onFile10 = normalizeUsPhoneLast10(consumedCust?.phone);
    return !!submitted10 && submitted10 === onFile10;
  }
  const submittedEmail = String(submitted?.email || '').trim().toLowerCase();
  return !!submittedEmail && submittedEmail === String(consumedCust?.email || '').trim().toLowerCase();
}

const EXACT_US_PHONE_SQL = "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (?, ?) AND (TRIM(COALESCE(phone, '')) NOT LIKE '+%' OR TRIM(COALESCE(phone, '')) LIKE '+1%')";

function queryActiveCustomerByPhone(rawDigits) {
  const phone10 = normalizeUsPhoneLast10(rawDigits);
  const query = phone10
    ? db('customers').whereRaw(EXACT_US_PHONE_SQL, [phone10, `1${phone10}`])
    : db('customers').whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?", [rawDigits]);
  return query
    .where(function () {
      this.whereNull('deleted_at');
    })
    .andWhere(function () {
      this.whereNull('active').orWhere('active', true);
    });
}

async function findExistingCustomerForPhoneConfirm(phoneDigits, customerId) {
  const phone10 = normalizeUsPhoneLast10(phoneDigits);
  if (!phone10) return null;
  const isUsMatch = (row) => !!row && (!row.phone || normalizeUsPhoneLast10(row.phone) === phone10);
  if (customerId) {
    const matched = await queryActiveCustomerByPhone(phone10).where('id', customerId).first();
    if (isUsMatch(matched)) return matched;
  }
  const found = await queryActiveCustomerByPhone(phone10).first();
  return isUsMatch(found) ? found : null;
}

async function resolveSelfBookingPhoneOwner(phoneDigits, customerId) {
  const phone10 = normalizeUsPhoneLast10(phoneDigits);
  if (!phone10) {
    return { error: { ok: false, status: 400, error: 'Please enter a valid 10-digit US phone number.' } };
  }
  const existing = await findExistingCustomerForPhoneConfirm(phone10, customerId);
  if (!existing) return { custId: null };
  if (!customerId) {
    // NOTE: a new_customer double-submit retry lands here (the first
    // attempt created the profile) and gets this 409 rather than an
    // idempotent replay — deliberately. Phone + date + start time is
    // NOT proof of identity on a public route; replaying the booking
    // row + confirmation code here would let anyone with a
    // customer's phone number probe slots and harvest booking
    // details. The in-transaction replay guard still covers callers
    // that proved identity (customer_id / estimate token).
    return { error: { ok: false, status: 409, error: 'This phone number is already on file. Please verify the customer profile before booking.' } };
  }
  if (String(existing.id) !== String(customerId)) {
    return { error: { ok: false, status: 400, error: 'Customer lookup mismatch' } };
  }
  // Phone + customer_id resolves the BOOKING, but is knowledge, not
  // possession: the id comes from the public address lookup and the
  // phone can be typed by anyone who knows it. Not enough to WRITE a
  // unit onto the record — only token-proven estimate paths backfill.
  return { custId: existing.id };
}

function invalidateEstimateSlotCaches() {
  try {
    require('../services/estimate-slot-availability').invalidateAllEstimates();
  } catch { /* best-effort */ }
}

const customerLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: unauthenticatedAuthLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookups — please try again later.' },
});

// GET /api/booking/customer-lookup?phone=9415551234 OR ?address=...&city=...&zip=...
router.get('/customer-lookup', noStore, customerLookupLimiter, async (req, res, next) => {
  try {
    const { phone, address, city, zip, unit } = req.query;
    const customerFields = ['id', 'first_name', 'last_name', 'email', 'address_line1', 'address_line2', 'city', 'state', 'zip'];
    const phoneCustomerFields = [...customerFields, 'phone'];
    let customer = null;

    if (phone) {
      const digits = normalizeUsPhoneLast10(phone);
      if (!digits || !address) return res.json({ customer: null });

      // SECURITY: never disclose a customer's PII (name/email/address) on a
      // phone number alone — that lets anyone enumerate identities from a
      // number they merely possess. Validate stored NANP numbers, match the
      // submitted address across all shared-phone profiles, prefer exact unit
      // matches via narrowCandidatesByUnit, and fail closed when multiple
      // profiles remain ambiguous.
      const candidates = await queryActiveCustomerByPhone(digits).select(phoneCustomerFields);
      const addressMatched = (candidates || []).filter(
        (row) => normalizeUsPhoneLast10(row.phone) === digits && addressMatchesCustomer(row, address, zip, unit),
      );
      const submittedUnit = unit || splitStreetLineUnit(address).unit;
      const narrowed = narrowCandidatesByUnit(addressMatched, submittedUnit);
      customer = narrowed.length === 1 ? narrowed[0] : null;
      // address_line2 is needed ABOVE for the unit-aware match but must not
      // be disclosed: a blank submitted unit stays compatible by design, so
      // phone + street knowledge would otherwise read back the apartment
      // number. Same for a legacy unit still inline in address_line1 — the
      // response carries the street only. The booking UI never consumes
      // either field from this response.
      if (customer) {
        const { address_line2: _undisclosedUnit, phone: _internalPhone, ...publicCustomer } = customer;
        publicCustomer.address_line1 = splitStreetLineUnit(publicCustomer.address_line1 || '').street
          || publicCustomer.address_line1;
        return res.json({ customer: publicCustomer });
      }
      return res.json({ customer: null });
    }

    if (address) {
      // SECURITY: an unauthenticated caller must not be able to turn a street
      // address into the resident's PII (name / email / home address) — a
      // doxxing vector. Disclose ONLY the opaque customer id + a match boolean,
      // never personal details. The id is required so a recognized returning
      // customer is linked to their account at step 1; without it the account
      // link would depend on the racy step-3 phone lookup and a fast Confirm
      // would hit the phone-on-file guard (409) on a valid booking. Tightening
      // the id->booking trust (book-on-behalf via a guessed address) is a
      // separate, pre-existing hardening item, not in scope here.
      const match = await findUniqueCustomerByAddress(address, city, zip, unit);
      return res.json({
        customer: match ? { id: match.id } : null,
        possible_match: !!match,
      });
    }

    res.json({ customer: null });
  } catch (err) { next(err); }
});

// GET /api/booking/config — public booking config so the UI can gate properly
router.get('/config', async (req, res, next) => {
  try {
    const { isEnabled } = require('../config/feature-gates');
    const config = (await db('booking_config').first()) || {};
    res.json({
      enabled: isEnabled('selfBooking') && config.enabled !== false,
      // Customers-only mode (GATE_BOOKING_CUSTOMERS_ONLY): the funnel must
      // verify a current customer (portal OTP) before booking unless the
      // entry carries an estimate token. /confirm enforces this server-side
      // regardless — this flag just lets the client show the gate up front.
      customers_only: isEnabled('bookingCustomersOnly'),
      // Marketing-site (astro /book) AI search bar — fail-closed dark-ship
      // flag; the portal's own booking surfaces don't read this.
      ai_search: isEnabled('bookAiSearch'),
      // Multi-service selector on /book — fail-closed dark-ship flag; the
      // server independently refuses composite service keys while off.
      multi_service: isEnabled('multiServiceBooking'),
      // "Can't find a time?" block + preferred day/time request form
      // (GATE_BOOK_PREFERRED_TIME) — fail-closed dark-ship flag; the POST
      // route also answers 404 while off.
      preferred_time: bookPreferredTimeLive(),
      advance_days_min: config.advance_days_min ?? 0,
      advance_days_max: config.advance_days_max ?? 14,
      slot_duration_minutes: config.slot_duration_minutes ?? 60,
      day_start: config.day_start || '08:00',
      day_end: config.day_end || '18:00',
    });
  } catch (err) { next(err); }
});

// Furthest out a customer can browse/search for a slot. The default window
// stays narrow (advance_days_max, ~14d); this only opens up when the customer
// explicitly picks a later date or searches via the Waves AI bar.
const MAX_BOOKING_HORIZON_DAYS = 90;

// Short-lived HMAC token minted in the availability response and REQUIRED by
// /capture-intent. It proves the caller went through a real booking-availability
// fetch (the funnel always does) rather than POSTing raw — so the public capture
// endpoint can't be used to seed abandoned-booking recovery SMS/email to
// arbitrary recipients. Bound to expiry (not to the phone, which the funnel
// doesn't prove); combined with the per-IP limiter this caps abuse to the funnel
// flow at ~12/min for the token's lifetime.
const CAPTURE_TOKEN_SECRET = process.env.JWT_SECRET || process.env.BOOKING_CAPTURE_SECRET || 'waves-booking-capture-dev';
const CAPTURE_TOKEN_TTL_MS = 30 * 60 * 1000;
// Bind the token to the requesting IP (trust proxy is set, so req.ip is the
// client). This stops "fetch one token, then POST many victim phones" — a
// captured token is only usable from the IP that minted it, so reuse is bounded
// by the same per-IP rate limiter. Hashed so the token never leaks the address.
// (CGNAT/mobile IP rotation just fails closed → that capture is skipped, no error.)
function captureIpKey(req) {
  const xff = req && req.headers && typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0].trim() : '';
  const ip = (req && req.ip) || xff || '';
  return crypto.createHmac('sha256', CAPTURE_TOKEN_SECRET).update(`ip:${ip}`).digest('base64url').slice(0, 16);
}
function mintCaptureToken(ipKey = '', now = Date.now()) {
  const exp = now + CAPTURE_TOKEN_TTL_MS;
  const sig = crypto.createHmac('sha256', CAPTURE_TOKEN_SECRET).update(`capture:${exp}:${ipKey}`).digest('base64url');
  return `${exp}.${sig}`;
}
function verifyCaptureToken(token, ipKey = '', now = Date.now()) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const [expStr, sig] = token.split('.');
  const exp = parseInt(expStr, 10);
  // Reject expired tokens and any exp implausibly far in the future (forged).
  if (!Number.isFinite(exp) || now > exp || exp > now + CAPTURE_TOKEN_TTL_MS + 60000) return false;
  const expected = crypto.createHmac('sha256', CAPTURE_TOKEN_SECRET).update(`capture:${exp}:${ipKey}`).digest('base64url');
  try {
    return !!sig && sig.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch { return false; }
}

// A slot counts as "nearby" (route-efficient) when its detour is small enough
// to earn one of the proximity reasons — i.e. a tech is already working close
// by. Drives the soft "no route near you that day yet" messaging downstream.
const NEARBY_DETOUR_MINUTES = 15;

// Voice-only proximity marker computed from confirmed occupancy assigned to the
// offered technician (never unassigned visits, never holds, fails closed when
// occupancy is unavailable). Non-voice callers never pass includeVoiceAreaCue
// and stay byte-for-byte identical.
function withVoiceAreaCue(slot, occupiedByDate, includeVoiceAreaCue) {
  if (!includeVoiceAreaCue) return slot;
  const detour = slot && slot.detour_minutes != null ? Number(slot.detour_minutes) : NaN;
  const techId = slot && slot.technician_id != null ? String(slot.technician_id) : '';
  const rows = occupiedByDate && typeof occupiedByDate.get === 'function'
    ? (occupiedByDate.get(slot.date) || [])
    : null;
  const hasAssignedStop = Boolean(
    rows && techId && rows.some((row) => (
      !row.hold
      && row.technician_id != null
      && String(row.technician_id) === techId
      && row.lat != null
      && row.lng != null
      && Number.isFinite(Number(row.lat))
      && Number.isFinite(Number(row.lng))
    )),
  );
  const inArea = hasAssignedStop && Number.isFinite(detour) && detour >= 0 && detour <= NEARBY_DETOUR_MINUTES;
  return { ...slot, tech_already_in_area: inArea };
}

// Whole-hour windows offered on a day with no existing stops, so a customer
// who picks/searches an otherwise-empty day gets real choice across the open
// block instead of just the 8 AM gap start. Shared grid
// (scheduling/customer-windows.js); noon is a normal hour.
const OPEN_DAY_WINDOWS = CUSTOMER_HOUR_GRID;

// Rain chips: office point for the NWS daily rain outlook. Rain is a DAILY
// value on these surfaces, and SWFL storm systems are regional — one
// office-point lookup covers the whole service area without leaking
// per-customer coordinates into a weather API call chain.
const RAIN_OFFICE_POINT = { lat: 27.4217, lng: -82.4065 };
// A page that must wait on another outside answer before its list (the county check) calls this first: the list then
// joins the same forecast read instead of starting it after that wait.
const readRainOutlook = () => require('../services/weather-forecast')
  .getDailyRainOutlookBounded(RAIN_OFFICE_POINT.lat, RAIN_OFFICE_POINT.lng)
  .catch(() => null);

function inTimeOfDay(startTimeHHMM, timeOfDay) {
  if (!timeOfDay || timeOfDay === 'any') return true;
  const min = timeToMin(startTimeHHMM);
  if (timeOfDay === 'morning') return min < 12 * 60;
  // afternoon + evening both land inside the 12pm–5pm working window
  return min >= 12 * 60;
}

// Resolve service coordinates from any of: explicit lat/lng, a linked estimate's
// customer, a free-text address, or a city's service-zone center. Shared by
// /availability and /find-slots.
//
// `disclosable`: whether the coords may be echoed EXACTLY on a public response.
// Caller-supplied lat/lng or a geocode of the caller's own address disclose
// nothing the caller doesn't already hold; coords pulled off an ESTIMATE's
// customer record (estimate_id is a raw public-URL value with no ownership
// check here) would hand out someone else's rooftop-accurate location, so the
// public routes round those (roundPublicCoord). Slot computation always uses
// the exact values either way.
function firstNonblankAddressValue(...values) {
  return values.map(value => String(value ?? '').trim()).find(Boolean) || '';
}

async function resolveBookingCoords({ lat, lng, address, city, estimate_id }) {
  let resolvedLat = lat ? parseFloat(lat) : null;
  let resolvedLng = lng ? parseFloat(lng) : null;
  let disclosable = !!(resolvedLat && resolvedLng);

  if ((!resolvedLat || !resolvedLng) && estimate_id) {
    const est = await db('estimates').where('id', estimate_id).first();
    if (est?.customer_id) {
      const c = await db('customers').where('id', est.customer_id)
        .select('latitude', 'longitude', 'address_line1', 'city', 'state', 'zip').first();
      if (c?.latitude && c?.longitude) {
        resolvedLat = parseFloat(c.latitude);
        resolvedLng = parseFloat(c.longitude);
      } else if (c) {
        const addr = [c.address_line1, c.city, c.state, c.zip].filter(Boolean).join(', ');
        if (addr) {
          const geo = await geocodeAddress(addr);
          resolvedLat = geo.lat; resolvedLng = geo.lng;
        }
      }
    }
  }

  if ((!resolvedLat || !resolvedLng) && address) {
    const geo = await geocodeAddress(address);
    resolvedLat = geo.lat; resolvedLng = geo.lng;
    disclosable = true;
  }

  if ((!resolvedLat || !resolvedLng) && city) {
    const zone = await fallbackZoneCenter(city);
    if (zone) { resolvedLat = zone.lat; resolvedLng = zone.lng; }
  }

  return { lat: resolvedLat, lng: resolvedLng, disclosable };
}

// /book's offer location (/availability and /find-slots). When the request is
// for an existing customer — the estimate's account property selected by the
// typed address/unit, else the unique customer at that address (the step-1
// lookup's own match) — confirmation books at
// customerBookingLocation and refuses an offer signed on any other grid cell,
// so the offer is built there too (Codex #4992 P1: a staff-verified pin the
// address geocoder never returns would refuse every retry), and never
// echoed exactly — it is a customer record's pin. A validated optional
// bearer supplies the same account identity for bare signed-in entries;
// estimate identity takes precedence for estimate links. Both offer routes
// and /confirm ignore ambient bearer identity while customers-only is off.
// Everyone else keeps resolveBookingCoords. estimate_id is a raw public
// value: only a UUID (LEAD_ID_RE's shape) is looked up.
async function resolveOfferCoords({
  lat, lng, address, city, state, zip, unit, estimate_id,
  authedCustomer,
}) {
  let customer = null;
  let estimateBound = false;
  const parsed = parseRawAddress(address || '');
  const line1 = firstNonblankAddressValue(parsed.line1, address);
  const locality = {
    city: firstNonblankAddressValue(city, parsed.city),
    state: firstNonblankAddressValue(state, parsed.state),
    zip: firstNonblankAddressValue(zip, parsed.zip),
  };
  const submittedUnit = firstNonblankAddressValue(unit, submittedInlineUnit(line1));
  if (LEAD_ID_RE.test(String(estimate_id || ''))) {
    const customerId = (await db('estimates').where('id', estimate_id).first('customer_id'))?.customer_id;
    estimateBound = !!customerId;
    if (customerId) {
      const primary = await db('customers').where({ id: customerId }).whereNull('deleted_at')
        .first('id', 'account_id', 'active', 'deleted_at', 'latitude', 'longitude',
          'address_line1', 'address_line2', 'city', 'state', 'zip');
      customer = await findAccountPropertyByAddress(primary, {
        address: line1, zip: locality.zip, unit: submittedUnit,
      });
    }
  }
  if (!estimateBound && authedCustomer) {
    customer = await findAccountPropertyByAddress(authedCustomer, {
      address: line1, zip: locality.zip, unit: submittedUnit,
    });
    // Callers supply a bearer row only under customers-only, matching
    // confirmation's account boundary and its location binding.
    if (!customer) return { lat: null, lng: null, disclosable: false };
  }
  // A bound estimate proves one account. If its submitted property matches
  // none of that account's rows, confirmation refuses it; do not fall through
  // to another household's globally unique address or the estimate's old pin.
  if (estimateBound && !customer) return { lat: null, lng: null, disclosable: false };
  if (!customer && address) {
    const customerId = (await findUniqueCustomerByAddress(
      line1,
      locality.city,
      locality.zip,
      submittedUnit,
    ))?.id;
    customer = customerId
      ? await db('customers').where({ id: customerId })
        .first('id', 'account_id', 'latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip')
      : null;
  }
  const pin = customer ? await customerBookingLocation(customer) : null;
  if (customer) return pin ? { ...pin, disclosable: false } : { lat: null, lng: null, disclosable: false };
  const stateZip = [locality.state, locality.zip].filter(Boolean).join(' ');
  const geocodeAddressLine = [line1, locality.city, stateZip].filter(Boolean).join(', ');
  return resolveBookingCoords({ lat, lng, address: geocodeAddressLine, city: locality.city, estimate_id: null });
}

// Load the singleton booking_config row, falling back to the same defaults the
// public routes use. Exported so non-route callers (e.g. the voice agent's
// read-only quoting tools) share one source of truth for the config window.
async function loadBookingConfig() {
  return (await db('booking_config').first()) || {
    advance_days_min: 0, advance_days_max: 14,
    slot_duration_minutes: 60,
    day_start: '08:00', day_end: '18:00',
    max_self_books_per_day: 3,
  };
}

// The slot rules a config row implies — ONE derivation shared by the
// availability builder (which offers slots) and createSelfBooking (which
// commits them), so a forged /confirm payload can never book a slot the
// builder would not have offered.
function bookingSlotWindow(config = {}) {
  config = applySchedulingPolicy(config);
  return {
    slotGridMinutes: 60,
    dayStartMin: timeToMin(config.day_start || '08:00'),
    dayEndMin: timeToMin(config.day_end || '18:00'),
  };
}

// The /book funnel's service catalog, mirrored server-side (booking-audit
// round 3). The DB `services` catalog keys (pest_general_quarterly,
// mosquito_monthly, …) don't map 1:1 onto the funnel's coarse booking
// categories, so this mirror of the client SERVICES array
// (client/src/pages/PublicBookingPage.jsx — keep the two in sync) is the
// server's authority for what each funnel service's visit takes. A known key
// pins the duration outright; the caller-sent minutes then only matter for
// unknown/legacy service labels, where the 45–90 catalog-range clamp remains.
// PRE_CUSTOMER_PIPELINE_STAGES lives in services/booking-contact-linked-handoff.js
// (shared with capture-intent and the abandoned-booking recovery worker).
const {
  PRE_CUSTOMER_PIPELINE_STAGES, establishedContactLinkedDraft, loadContactLinkedAccountRows, isBlockingLinkedRow,
} = require('../services/booking-contact-linked-handoff');

// Contact-linked quote-wizard handoff → established customer (B11).
//
// public-quote links a draft to any existing customer matching the
// UNVERIFIED contact the anonymous quoter typed and returns the handoff token
// to that same caller, so under the customers-only gate the token must not
// turn a typed phone + street into "I am that customer". The gate tags such a
// binding (contactLinkedHandoff); THIS runs inside the booking transaction,
// with the bound customer row already share-locked (an UPDATE promoting a
// lead to an established stage cannot land between this read and the
// commit), after the address bind and the signed-slot validation — so the
// refusal is neither a stale gate-time read nor an early oracle for "is this
// contact a customer". The one exception is a lost-response retry of a
// booking that ALREADY committed: the first wizard booking promotes its own
// lead to 'won' in its transaction, so an identical retry must still reach
// the idempotent replay. That retry is recognized only when a live booking
// already consumed THIS draft for the SAME slot tuple under the bound
// customer AND the submitted contact is that customer's — by phone, or by
// email when the draft itself was linked by that email (a new/different
// typed phone must not strand the retry).
const ESTABLISHED_HANDOFF_REFUSAL_MESSAGE = 'This contact is already on file with Waves. To book as an existing customer, please sign in to your customer portal with the code we text you, then book from the Book page — or call (941) 297-5749 and we will get you scheduled.';

async function assertContactLinkedHandoffProvisional(trx, {
  handoff, pricingEstimateId, slotDate, slotStart, newCustomer,
}) {
  if (!handoff?.rootId || !handoff?.boundId) return;
  // Account-wide, through the ONE shared classifier (capture-intent and the
  // recovery worker use it too): blocked when the draft-linked row OR any
  // sibling property row on its account (including the row the address bound)
  // is established. The bound row is always in the account, but a vanished
  // root falls back to reading it directly.
  let { root, rows } = await loadContactLinkedAccountRows(trx, handoff.rootId, { forShare: true });
  if (!rows.some((r) => String(r.id) === String(handoff.boundId))) {
    const boundRow = await trx('customers').where({ id: handoff.boundId }).forShare().first('id', 'pipeline_stage', 'phone', 'email', 'deleted_at');
    if (boundRow) rows = [...rows, boundRow];
  }
  // A missing root, or any archived / established linked row, blocks.
  if (root && !rows.some(isBlockingLinkedRow)) return;
  const last10 = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };
  const lcEmail = (v) => String(v || '').trim().toLowerCase();
  // The linking contact belongs to the draft-linked ROOT row (A) — the row
  // findExistingCustomerByContact matched — which can differ from the account
  // property row the address bound (B). Contact is judged against A; the
  // consumed booking below is still required under B.
  const linkRow = rows.find((r) => String(r.id) === String(handoff.rootId))
    || rows.find((r) => String(r.id) === String(handoff.boundId));
  const consumed = await trx('scheduled_services as ss')
    .join('self_booked_appointments as sba', 'sba.id', 'ss.self_booking_id')
    .where('ss.source_estimate_id', pricingEstimateId)
    .where('ss.customer_id', handoff.boundId)
    .where('sba.date', slotDate)
    .where('sba.start_time', slotStart)
    .whereNot('sba.status', 'cancelled')
    .first('ss.id');
  if (consumed) {
    const typed10 = last10(newCustomer?.phone);
    const typedEmail = lcEmail(newCustomer?.email);
    const draft = await trx('estimates').where({ id: pricingEstimateId }).first('customer_email');
    const phoneMatches = !!typed10 && typed10 === last10(linkRow?.phone);
    const emailMatches = !!typedEmail && typedEmail === lcEmail(linkRow?.email)
      && lcEmail(draft?.customer_email) === lcEmail(linkRow?.email);
    if (phoneMatches || emailMatches) return;
  }
  throw Object.assign(new Error(ESTABLISHED_HANDOFF_REFUSAL_MESSAGE), {
    statusCode: 409,
    isOperational: true,
    code: 'ESTABLISHED_CUSTOMER_SIGN_IN',
  });
}

// A refused (or never-eligible) contact-linked handoff must leave NO open
// abandoned-booking recovery intent behind: the recovery cron texts/emails
// the intent's phone/email (the real customer's, when an attacker quoted with
// their contact). Scoped to the HMAC-verified draft id ONLY: a draft's stored
// contact and the caller's typed contact are both anonymous input, so neither
// may widen the suppression to other people's intents. Every capture staged
// through this handoff carries the verified id. booking_intents.suppressed is
// the cron's kill flag — every recovery selection filters `suppressed = false`.
async function suppressRecoveryIntents(conn, { pricingEstimateId }) {
  if (!pricingEstimateId) return;
  await conn('booking_intents')
    .whereNull('converted_at')
    .where('pricing_estimate_id', String(pricingEstimateId))
    .update({ suppressed: true, updated_at: conn.fn.now() });
}

const BOOKING_FUNNEL_SERVICE_DURATIONS = {
  pest_control: 60,
  lawn_care: 60,
  // 60 (owner ruling 2026-08-27): the funnel's 45 under-reserved the visit
  // against the 60-minute catalog authority (mosquito_monthly /
  // mosquito_seasonal default_duration_minutes) — the wizard-series
  // activation had to extend every first visit and seed follow-ups at 60.
  // Fewer 45-minute offers on the public site is the accepted trade.
  mosquito: 60,
  tree_shrub: 60,
  termite: 90,
  rodent: 60,
  bora_care: 120,
  ...SERVICE_BOOKING_POLICY.UNLOCKED_FUNNEL_DURATIONS,
};
// Display-label aliases (the funnel's /confirm sends the label as
// service_type) — defensive only; the funnel also posts the raw service_id.
const BOOKING_FUNNEL_SERVICE_ALIASES = {
  'pest control': 'pest_control',
  'lawn care': 'lawn_care',
  'mosquito control': 'mosquito',
  'tree & shrub': 'tree_shrub',
  'termite inspection': 'termite',
  'rodent control': 'rodent',
  // Both name generations: pre- and post-2026-08-25 catalog rename.
  'bora-care wood treatment': 'bora_care',
  'bora-care wood treatment service': 'bora_care',
  ...SERVICE_BOOKING_POLICY.UNLOCKED_FUNNEL_ALIASES,
};
// Canonical display label per funnel key — the ONLY label shape that ever
// persists or renders from a client-supplied service value. The raw string
// reaches the customer confirmation page (/status/:code), the owner-alert
// SMS, and admin/tech dispatch, so an unrecognized label must fall back to a
// server-owned value, never echo through.
const BOOKING_FUNNEL_SERVICE_LABELS = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito Control',
  tree_shrub: 'Tree & Shrub',
  termite: 'Termite Inspection',
  rodent: 'Rodent Control',
  bora_care: 'Bora-Care Wood Treatment Service',
  ...SERVICE_BOOKING_POLICY.UNLOCKED_FUNNEL_LABELS,
};
// Normalized funnel service key ('' when the value names no funnel service).
// Own-property checks only: plain-object lookup would let "__proto__" /
// "constructor" pass normalization and hand back inherited objects instead
// of catalog values.
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// Multi-service bookings (GATE_MULTI_SERVICE_BOOKING, owner-authorized
// 2026-07-23): a composite key is 2-3 funnel keys joined by '+', sorted
// (canonical form) — it flows through the SAME signed-offer path as a
// single key, so slot_sig covers the combined scope and summed duration.
// Gate off ⇒ composites normalize to '' (the existing unknown-service
// path: clamped duration, server-owned fallback label, and /confirm's
// empty-serviceKey slot_sig rejection) — fail closed with zero new code
// paths for crafted posts.
const MAX_MULTI_BOOKING_SERVICES = 3;
function normalizeBookingServiceKeys(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return [];
  const parts = text.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('multiServiceBooking')) return [];
    if (parts.length > MAX_MULTI_BOOKING_SERVICES) return [];
  }
  const keys = [];
  for (const part of parts) {
    let key = '';
    if (hasOwn(BOOKING_FUNNEL_SERVICE_DURATIONS, part)) key = part;
    else if (hasOwn(BOOKING_FUNNEL_SERVICE_ALIASES, part)) key = BOOKING_FUNNEL_SERVICE_ALIASES[part];
    if (!key) return []; // one unknown part invalidates the whole value
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.sort();
}
function normalizeBookingServiceKey(value) {
  return normalizeBookingServiceKeys(value).join('+');
}
// Allowlisted display label for a client-supplied service value ('' when the
// value names no funnel service). Composites join per-service labels.
function canonicalBookingServiceLabel(value) {
  const keys = normalizeBookingServiceKeys(value);
  if (!keys.length) return '';
  return keys.map((key) => BOOKING_FUNNEL_SERVICE_LABELS[key]).join(' + ');
}

// Stable location scope for signed offers: the server-resolved coordinates
// the slot computation ran on, rounded to the same ~1 km grid the public
// responses disclose (roundPublicCoord) — so the exact/rounded echo split
// never changes the key, and re-rounding an already-rounded echo is a no-op.
function bookingOfferLocationKey(lat, lng) {
  const rl = roundPublicCoord(lat);
  const rg = roundPublicCoord(lng);
  if (rl == null || rg == null) return '';
  return `${rl.toFixed(2)},${rg.toFixed(2)}`;
}

// Server-side duration. A recognized funnel service derives its duration from
// the server-side catalog mirror above — the client-sent minutes are ignored
// outright, so a crafted duration can neither shrink the overlap-check window
// nor shape the offers the builder SIGNS. Unknown service labels keep the
// legacy clamp: honored only inside the range the funnel catalog actually
// emits (45–90); anything outside it (a forged 1-minute slot, a day-blocking
// 600) falls back to the configured slot duration.
const MIN_BOOKING_DURATION_MINUTES = 45;
const MAX_BOOKING_DURATION_MINUTES = 90;
function resolveBookingDuration(requested, config = {}, serviceKey = '') {
  const keys = String(serviceKey || '').split('+').filter(Boolean);
  const catalog = keys.length && keys.every((k) => hasOwn(BOOKING_FUNNEL_SERVICE_DURATIONS, k))
    ? keys.reduce((sum, k) => sum + BOOKING_FUNNEL_SERVICE_DURATIONS[k], 0)
    : 0;
  if (catalog) return catalog;
  const n = parseInt(requested, 10);
  if (Number.isInteger(n) && n >= MIN_BOOKING_DURATION_MINUTES && n <= MAX_BOOKING_DURATION_MINUTES) return n;
  return config.slot_duration_minutes || 60;
}

// Internal callback visits (callbackVisit — reservice-public only) carry a
// SERVER-resolved duration from the re-service catalog row, never client
// input, so they get a lower floor than the public funnel: re-services are
// true 15–30 min visits, and honoring that is what lets the availability
// builder fit them into route gaps a 45-min floor would reject. The band
// still bounds a bad catalog edit; out-of-band falls back like the funnel.
const MIN_CALLBACK_DURATION_MINUTES = 15;
function resolveCallbackDuration(requested, config = {}) {
  const n = parseInt(requested, 10);
  if (Number.isInteger(n) && n >= MIN_CALLBACK_DURATION_MINUTES && n <= MAX_BOOKING_DURATION_MINUTES) return n;
  return config.slot_duration_minutes || 60;
}

// Commit-time mirror of the builder's addCandidate constraints (grid
// alignment, day window). Returns null when the slot is one the
// builder could have offered, else a customer-facing rejection message.
function validateBookingSlotGeometry({ startMin, duration, config }) {
  const { slotGridMinutes, dayStartMin, dayEndMin } = bookingSlotWindow(config);
  const endMin = startMin + duration;
  if (startMin % slotGridMinutes !== 0) {
    return 'That start time isn\'t one of our bookable slots — please pick another.';
  }
  if (startMin < dayStartMin || endMin > dayEndMin
    || (capacityEnabled() && !placementFitsShift(startMin, endMin))) {
    return 'That time is outside our working hours — please pick another slot.';
  }
  return null;
}

// Commit-time mirror of the availability builder's ET date bounds: /availability
// clamps every offer to [today+advance_days_min, today+MAX_BOOKING_HORIZON_DAYS]
// (see its minDate/maxDate), so a direct /confirm POST must not be able to book
// a day the builder could never have offered. Anchored to ET calendar days like
// the builder, so the bounds don't shift between 8 PM ET and midnight UTC.
// Returns null when the date is bookable, else a customer-facing rejection.
// `now` is injectable for tests only.
function validateBookingSlotDate(slotDateStr, config = {}, now = new Date()) {
  // Round-trip the calendar day FIRST: the upstream regex admits impossible
  // dates like 2026-09-31, which sit lexically inside the bounds below and
  // previously only exploded inside Postgres — AFTER the route had created
  // the customer row, stranding an orphan profile (booking-audit round 2).
  if (!isRealCalendarDate(slotDateStr)) {
    return 'That date isn\'t a real calendar day — please pick another.';
  }
  const minDate = etDateString(addETDays(now, config.advance_days_min ?? 0));
  const maxDate = etDateString(addETDays(now, MAX_BOOKING_HORIZON_DAYS));
  if (slotDateStr < minDate) {
    return 'That date is no longer open for online booking — please pick a later day.';
  }
  if (slotDateStr > maxDate) {
    return 'That date is beyond our online booking window — please pick an earlier day.';
  }
  return null;
}

// Exact service coordinates never belong on a public response body:
// resolveBookingCoords can derive them from an estimate's CUSTOMER record
// (estimate_id) or a geocode, so echoing them precisely would hand a caller
// someone's rooftop-accurate location. Caller-supplied coords are echoed
// exactly (they already know them); server-resolved ones are rounded to
// ~2 decimal places (~1 km) — coarse enough to hide the address, precise
// enough for the funnel's slot-search round-trips.
function roundPublicCoord(value) {
  return (value == null || !Number.isFinite(Number(value)))
    ? null
    : Math.round(Number(value) * 100) / 100;
}

// Confirmation codes: the shared CSPRNG generator lives in
// utils/slot-offer-token.js (imported above) so EVERY writer of
// confirmation_code — this route AND services/availability.js's zone-engine
// confirmBooking — mints the same ≈50-bit codes; /status/:code serves both.

// Idle minutes a candidate would leave next to its nearest committed
// neighbours (owner bug report 2026-09-23) — 0 when it sits right against
// the required drive+buffer gap on a side, which every packed candidate
// does on at least one side by construction. Used only to break a
// compareRankedSlots score tie toward the less hole-making option; degrades
// to 0 (no occupancy map, or no neighbour on a side). `candidate`
// ({ lat, lng, durationMinutes, expectedMinutes }, Codex r7 P2) is the SAME
// entity the violatesTravelGap mirror beside this call already builds —
// omitting it previously silently degraded requiredGapMinutes to the legacy
// full-buffer formula (no credit) for this ranking metric alone, so a slot
// the mirror validated with credit could still rank as more hole-making
// than it really is and lose a tie to a genuinely worse option. Extracted
// to a top-level function (was a buildBookingAvailability closure) so it is
// independently testable.
function idleMinutesAgainst(dayOccupied, startMin, endMin, candidate = {}) {
  if (!Array.isArray(dayOccupied) || !dayOccupied.length) return 0;
  let idle = 0;
  const ownWindow = Number.isFinite(candidate.durationMinutes) ? candidate.durationMinutes : (endMin - startMin);
  const candidateEntity = {
    startMin, endMin, lat: candidate.lat ?? null, lng: candidate.lng ?? null, windowMinutes: ownWindow,
    expectedMinutes: Number.isFinite(candidate.expectedMinutes) ? Math.min(candidate.expectedMinutes, ownWindow) : ownWindow,
  };
  // The candidate's own EFFECTIVE end (start + its expected minutes, never
  // past its real end) — the "after" gap is real idle time only once the
  // candidate's actual work is done, not its full nominal window; a
  // credited candidate that finishes early leaves less idle time before the
  // next stop than its raw endMin would suggest.
  const effectiveEnd = startMin + candidateEntity.expectedMinutes;
  const before = dayOccupied.filter((b) => b.endMin <= startMin).sort((a, b) => b.endMin - a.endMin)[0];
  const after = dayOccupied.filter((b) => b.startMin >= endMin).sort((a, b) => a.startMin - b.startMin)[0];
  // The BEFORE stop's own effective end too (Codex r8 P2) — requiredGapMinutes
  // already credits the earlier side's padding into the required buffer (see
  // its header), so measuring free time from the stop's RAW endMin double-
  // counted that credit as extra idle: a 09:00-10:00 stop expected to
  // finish at 09:45 with a co-located 11:00 candidate has 75 real idle
  // minutes (11:00 - 09:45), not 60 (11:00 - 10:00, the raw end the OLD
  // code subtracted). Mirrors the AFTER side's own effectiveEnd treatment
  // for the candidate, via the SAME travel-gap.js helper.
  const beforeEffectiveEnd = before ? effectiveEndMinutes(before) : null;
  if (before) idle += Math.max(0, startMin - beforeEffectiveEnd - requiredGapMinutes(candidateEntity, before));
  if (after) idle += Math.max(0, after.startMin - effectiveEnd - requiredGapMinutes(candidateEntity, after));
  return idle;
}

// The arrival grace (minutes) a /book slot is offered under: 0 (strict) for
// any build without GATE_BOOK_ARRIVAL_GRACE, and for a slot that did not come
// from find-time's arrival-window route simulation (the only generator whose
// slots were checked against a grace at all). Returns -1 when the slot must
// NOT be offered at all — the offer-side twin of arrival-route.js's
// arrivalExceedsGrace (the commit's bound): a graced build never offers a
// slot whose simulated arrival delay is past the grace it would be signed
// under, since verifyArrivalCapacity would refuse it at confirm.
function bookSlotGrace(graceBuild, slot) {
  // Capacity mode (a graced build requires it) only ever produces
  // arrival-window slots, so this depends on the DATE alone. /confirm does not
  // re-read it: it takes the grace from the signed slot_sig field
  // (bookOfferPolicyLive), so a later env change cannot orphan this offer.
  if (!graceBuild) return 0;
  const grace = bookArrivalGraceMinutes({ date: slot.date });
  return delayWithinGrace(slot.arrival_delay_minutes, grace) ? grace : -1;
}

// /book's offer-side travel-gap mirror of the commit gate's strict probe.
// Graced builds (GATE_BOOK_ARRIVAL_GRACE) judge it with bookGapAdmits — the
// same rule the commit applies via bookClashesWaivable — everything else uses
// travelGapAdmission so hour-mode graced candidates are tagged for route certification.
function travelGapMirrorVerdict({ graceBuild, slot, slotGrace, candidateEntity, dayOccupied }) {
  if (!dayOccupied) return { refused: false, usedGrace: false };
  if (!graceBuild || !(slotGrace > 0)) {
    const admission = travelGapAdmission(candidateEntity, dayOccupied, {
      arrivalGraceMinutes: travelGapArrivalGraceMinutes(),
      technicianId: slot?.technician?.id || null,
      requireAssignedTech: true,
    });
    return { refused: !admission.allowed, usedGrace: admission.usedGrace };
  }
  const admitted = bookGapAdmits(candidateEntity, dayOccupied, {
    technicianId: slot.technician.id, grace: slotGrace, arrivalDelayMinutes: slot.arrival_delay_minutes,
  });
  return { refused: !admitted, usedGrace: false };
}

// Route check for the customer lists (GATE_CUSTOMER_ROUTE_CHECK, owner
// 2026-10-29; services/scheduling/customer-route-check.js). A `surface`
// ('book' | 'reschedule' | 'reservice' | 'inspection' | 'commercial_first_visit'
// | 'voice') opts the caller in; with the gate off or no surface this returns
// null and the module is never loaded. The target is the customer's pin as a
// new stop, with the visit being moved (excludeServiceIds) left out of the
// day. The voice agent is never filtered: its check runs detached, in shadow
// only, after the answer is built (its tool call times out at 3 seconds).
// `floor: false` (a crew build: a floor over the crew's slots is not /book's)
// keeps every removal. `verifiedOnly` (the hourly route check's asks, which
// count openings and run in the background) waits up to
// VERIFIED_CHECK_BUDGET_MS, and takes no list the check kept unchecked
// (applyRouteCheck throws). The hourly route check counts the days after today
// (its 'route_check' label), so a route that cannot be scored today, a stop
// being under way, does not cost it those days.
const VERIFIED_CHECK_BUDGET_MS = 15000;
function routeCheckTargetSpec({ lat, lng, duration, excludeServiceIds, serviceIdentity, serviceLabels, serviceKey, surface, routeCheckServiceId = null }) {
  if (routeCheckServiceId) return { serviceId: routeCheckServiceId, excludeServiceIds };
  const serviceType = serviceIdentity?.serviceType || serviceLabels?.[0] || serviceKey || null;
  const prospective = { lat, lng, estimated_duration_minutes: duration, ...(serviceType ? { service_type: serviceType } : {}), ...(surface === 'reservice' ? { is_callback: true } : {}) };
  return { prospective, excludeServiceIds };
}

function routeCheckPlan({
  surface, lat, lng, duration, excludeServiceIds, today, floor = true, verifiedOnly = false,
  serviceIdentity = null, serviceLabels = null, serviceKey = null, routeCheckServiceId = null, routeDays,
}) {
  if (!surface) return null;
  try {
    const routeCheck = require('../services/scheduling/customer-route-check');
    const mode = routeCheck.customerRouteCheckMode();
    if (mode === 'off') return null;
    return {
      routeCheck, surface, voice: surface === 'voice', today,
      mode: surface === 'voice' ? 'shadow' : mode,
      durationMinutes: duration,
      target: routeCheckTargetSpec({ lat, lng, duration, excludeServiceIds, serviceIdentity, serviceLabels, serviceKey, surface, routeCheckServiceId }),
      floor, verifiedOnly, routeDays,
      verifiedFrom: surface === 'route_check' ? etDateString(addETDays(today, 1)) : null,
      ...(verifiedOnly ? { budgetMs: VERIFIED_CHECK_BUDGET_MS } : {}),
    };
  } catch (err) {
    if (verifiedOnly) throw new Error(`route check unavailable: ${err.message}`);
    logger.warn(`[customer-route-check] unavailable: ${err.message}`);
    return null;
  }
}

async function certifyConfirmationGraced(candidates, targetOpts) {
  if (!Array.isArray(candidates) || !candidates.some(slotNeedsArrivalGrace)) return candidates;
  const gracedOnly = candidates.filter(slotNeedsArrivalGrace);
  try {
    const routeCheck = require('../services/scheduling/customer-route-check');
    const { slots } = await routeCheck.filterOfferedSlots({
      surface: 'confirm_grace', mode: 'shadow', slots: gracedOnly,
      target: routeCheckTargetSpec(targetOpts),
      durationMinutes: targetOpts.duration, today: targetOpts.today, floor: false, routeDays: targetOpts.routeDays,
    });
    const certified = new Set(Array.isArray(slots) ? slots : []);
    return candidates.filter((c) => !slotNeedsArrivalGrace(c) || certified.has(c));
  } catch {
    return dropUngraced(candidates);
  }
}

function resolveRouteCheckOpts(surface, noCustomerReads, confirmArgs) {
  const eff = routeCheckSurfaceFor(surface, noCustomerReads);
  return { stripUncertified: Boolean(eff) || Boolean(noCustomerReads), confirmTarget: !eff && !noCustomerReads ? confirmArgs : null };
}

async function applyRouteCheckWithFunnelFallback({ routeCheck, offerFunnel, zoneSlug, stampedCandidates, funneledCandidates, surface, noCustomerReads, confirmArgs, routeCheckOpts }) {
  const opts = routeCheckOpts || resolveRouteCheckOpts(surface, noCustomerReads, confirmArgs);
  const deadline = Date.now() + (routeCheck?.budgetMs || 1500);
  let effectiveFunneled = funneledCandidates;
  let routeCandidates = await applyRouteCheck(routeCheck, effectiveFunneled, opts);
  const excluded = new Set();
  while (offerFunnel && routeCandidates.length === 0 && effectiveFunneled.length > 0 && excluded.size < stampedCandidates.length) {
    const remainingBudgetMs = deadline - Date.now();
    if (remainingBudgetMs <= 0) break;
    effectiveFunneled.forEach((c) => excluded.add(c));
    const remaining = stampedCandidates.filter((c) => !excluded.has(c));
    if (!remaining.length) break;
    const nextPool = await funnelOfferPool(remaining, offerFunnel, { routeDaySlug: zoneSlug, conn: db });
    if (!nextPool.length) break;
    effectiveFunneled = nextPool;
    routeCandidates = await applyRouteCheck(routeCheck ? { ...routeCheck, budgetMs: remainingBudgetMs } : routeCheck, effectiveFunneled, opts);
  }
  return { routeCandidates, effectiveFunneled };
}

function fallbackRouteCandidates(candidates, stripUncertified) {
  return stripUncertified ? dropUngraced(candidates) : candidates;
}

async function applyRouteCheck(plan, candidates, { stripUncertified = false, confirmTarget = null } = {}) {
  // Confirmation rebuilds omit `surface` (stripUncertified=false): strict-clear
  // slots are never filtered, while any graced candidate is still certified via
  // placementAllowsGrace (shadow mode) so collapsing selects the certified tech.
  if (!plan && !stripUncertified) {
    return confirmTarget ? certifyConfirmationGraced(candidates, confirmTarget) : candidates;
  }
  if (!plan || plan.voice) return fallbackRouteCandidates(candidates, stripUncertified);
  let slots;
  let report;
  try {
    ({ slots, report } = await plan.routeCheck.filterOfferedSlots({ ...plan, slots: candidates }));
  } catch (err) {
    if (plan.verifiedOnly) throw new Error(`route check failed: ${err.message}`);
    logger.warn(`[customer-route-check] check failed, serving the unfiltered list: ${err.message}`);
    return fallbackRouteCandidates(candidates, stripUncertified);
  }
  // A caller that counts openings takes no list the check kept unchecked (customer-route-check.js uncheckedReason).
  const unchecked = plan.verifiedOnly && plan.routeCheck.uncheckedReason(report, { from: plan.verifiedFrom });
  if (unchecked) throw new Error(`route check: ${unchecked}`);
  return slots || fallbackRouteCandidates(candidates, stripUncertified);
}

function detachVoiceRouteCheck(plan, candidates) {
  if (!plan || !plan.voice) return;
  Promise.resolve().then(() => plan.routeCheck.filterOfferedSlots({ ...plan, slots: candidates }))
    .catch((err) => logger.warn(`[customer-route-check] voice shadow check failed: ${err.message}`));
}

// `crew` (availabilityForPin's read-only caller, the hourly route check): date ->
// the ids of the technicians who work that date (a Set), or null when that is
// unknown. A slot of a technician outside a date's known crew is dropped before
// any candidate is built, so the one-technician-per-start pick below chooses only
// among the technicians who work the day. A date the map leaves out or marks null
// keeps every technician; no map keeps every slot, as before. A crew build's
// customer route check keeps no floor (routeCheckPlan `floor: false`): the floor
// looks at the whole pool /book offers, and the crew's pool is a part of it.
function crewSlots(slots, crew) {
  if (!crew) return slots;
  return slots.filter((slot) => {
    const works = crew.get(slot.date);
    return !works || works.has(String(slot.technician?.id));
  });
}

// Core availability builder. Runs the route-aware slot finder over [rangeFrom,
// rangeTo], applies the whole-hour rules, then returns the
// curated best-4 (best-3 under the re-service profile — see rankProfile
// below) plus a full per-day breakdown. `timeOfDay` ('morning' |
// 'afternoon' | 'evening' | 'any') filters candidates for Waves AI searches.
// `selfServeNotice`: opt-in (default false) — set true by every SELF-SERVE
// caller (this file's /availability, /find-slots and capture-intent
// revalidation; reschedule-public.js; reservice-public.js) so a candidate
// starting within the self-serve notice window (owner ruling 2026-09-23,
// server/services/scheduling/self-serve-notice.js) is never offered. The
// voice-agent callers (relay-tools.js, relay-booking.js) deliberately leave
// this false — the call agent is unaffected by the notice rule.
// `rankProfile`: opt-in, unset for every caller except reservice-public.js
// (which always passes 'reservice'). See applyReserviceProfile,
// which owns every decision this profile makes (curateReserviceStrip's
// packed-first, at-most-3, latency-guarded strip and the is_best_fit
// lookup), so this function itself carries none of that branching. It only
// ever reorders `slots`/`days`' is_best_fit; the offered slot SET
// (days[].slots) is never filtered.
// `serviceLines`: opt-in capability categories of the service being booked
// (GATE_SERVICE_LINE_MAP=live only; see loadLineOfferRanking). A mapped line
// keeps only its home and gap technician's slots, home first at a start both
// have. No geometry changes: grace, packing and signatures are untouched.
// `bestSlotCount`: opt-in size of the curated `slots` list (curateSlots, one
// per date; unset = 4). Only reschedule-public.js passes it (6, for a visit
// waiting for the customer's pick); days[].slots is never affected.
// `technicianId`: opt-in. find-time searches that one technician's days only
// (its own technicianId filter). Only reschedule-public.js passes it: a visit
// that already has a technician keeps that technician.
// `zoneFunnelAddress`: opt-in address text, and `zoneFunnelCity` its city (a city decides the zone alone, the text
// only without one, as createSelfBooking stamps it from callbackVisit.zoneAddress), else `zoneFunnelCustomerCity`,
// the customer's city on file that the booking falls back to (slot-zone.js leadBookingZone). With GATE_SOUTH_ZONE_DAY_FUNNEL
// live and an address in a
// funneled far-south zone, the offered pool is funneled exactly as the estimate page's (funnelOfferPool).
// Per truck (GATE_MULTI_TECH_CONFIRM, owner rule B) find-time's slots of a truck on another truck's zone
// day go before any start is claimed (dropOtherTruckDays), so a start goes to the zone day's own truck.
// Surfaces that never redeem offers through POST /api/booking/confirm run
// their own auth/revalidation paths; omitting `slot_sig` blocks cross-surface
// replay onto /api/booking/confirm.
const NON_REDEEMABLE_OFFER_SURFACES = new Set([
  'reschedule', 'reservice', 'inspection', 'commercial_first_visit', 'voice',
]);
const MAKE_ROOM_SURFACES = new Set([
  'book', 'reschedule', 'reservice', 'inspection', 'commercial_first_visit',
]);
const MAKE_ROOM_WAIT_MS = 2500;

function omitInternalSlotKeys({ make_room: _omitted, ...slot }) {
  return slot;
}

/** Strips internal `make_room` flags before returning availability JSON publicly. */
function stripMakeRoomFlag(availability) {
  if (!availability || typeof availability !== 'object') return availability;
  return {
    ...availability,
    ...(Array.isArray(availability.slots) ? { slots: availability.slots.map(omitInternalSlotKeys) } : {}),
    ...(Array.isArray(availability.days) ? {
      days: availability.days.map((day) => ({
        ...day,
        slots: Array.isArray(day.slots) ? day.slots.map(omitInternalSlotKeys) : day.slots,
      })),
    } : {}),
  };
}

function bookingProspectiveService({ serviceKey = '', serviceIdentity = null, serviceLabels = null } = {}) {
  const label = serviceIdentity?.serviceType
    || (Array.isArray(serviceLabels) && serviceLabels.filter(Boolean).join(' '))
    || BOOKING_FUNNEL_SERVICE_LABELS[serviceKey]
    || null;
  const combined = String(serviceKey || '').includes('+') || /\s+\+\s+/.test(String(label || ''));
  return {
    ...(label ? { service_type: label } : {}),
    ...(combined ? { combined_services: true } : {}),
  };
}

function bookingCapabilityRows({ serviceIdentity = null, serviceLabels = null } = {}) {
  const labels = Array.isArray(serviceLabels) && serviceLabels.length
    ? serviceLabels.filter(Boolean)
    : (serviceIdentity?.serviceType ? [serviceIdentity.serviceType] : []);
  return labels.length ? labels.map((serviceType) => ({ service_type: serviceType })) : null;
}

function shiftPackingAnchors(anchors, shiftedServiceMinutes) {
  if (!shiftedServiceMinutes?.size) return anchors;
  return anchors.map((anchor) => {
    const mins = shiftedServiceMinutes.get(String(anchor.id));
    if (!mins) return anchor;
    return {
      ...anchor,
      rawStartMin: anchor.rawStartMin + mins,
      rawEndMin: anchor.rawEndMin + mins,
      expectedEndMin: anchor.expectedEndMin + mins,
    };
  });
}

function makeRoomFunnelAllows(slot, offerFunnel, funnelSeedDate) {
  if (!offerFunnel?.days) return true;
  const { onZoneDay } = require('../services/scheduling/zone-day-funnel');
  return onZoneDay(slot.date, slot.techId, offerFunnel.days, offerFunnel.techDays)
    || (Boolean(funnelSeedDate) && slot.date === funnelSeedDate && !offerFunnel.days.has(slot.date));
}

function resolveMakeRoomFunnelSeedDate(offerFunnel, funneledCandidates) {
  if (!offerFunnel?.days || !Array.isArray(funneledCandidates) || !funneledCandidates.length) return null;
  return funneledCandidates.some((c) => offerFunnel.days.has(c.date)) ? null : funneledCandidates[0].date;
}

function slotBlockedByServicePolicy({ serviceKey, serviceLabels = [], date, startTime, now }) {
  const keys = normalizeBookingServiceKeys(serviceKey);
  return (keys.length || serviceLabels.length)
    ? !SERVICE_BOOKING_POLICY.evaluateBookingSlotPolicy({ serviceKeys: keys, serviceLabels, date, startTime, enforceFunnelCombo: true, now }).ok
    : false;
}

function slotOutsideCustomerPolicy({ startMin, endMin, serviceKey, serviceLabels = [], date, startTime, now }) {
  return !customerWindowAdmits({ startMin, endMin }) || slotBlockedByServicePolicy({ serviceKey, serviceLabels, date, startTime, now });
}

function slotBlockedBySelfServeRules({ selfServeNotice, serviceKey, serviceLabels = [], date, startTime, now }) {
  return Boolean(selfServeNotice && (violatesSelfServeNotice({ date, startTime }, now) || slotBlockedByServicePolicy({ serviceKey, serviceLabels, date, startTime, now })));
}

function slotOutsideShiftBounds(day, startMin, endMin) {
  return startMin < day.openMin || endMin > day.closeMin;
}

function bookingMakeRoomAdmit({
  today, duration, config, shiftOf, selfServeNotice, timeOfDay = 'any', technicianId = null,
  offerFunnel = null, funnelSeedDate = null, outdoorHolds = [], serviceKey = '', serviceLabels = [],
}) {
  const { dayStartMin, dayEndMin } = bookingSlotWindow(config || {});
  const { slotBlockedByOutdoorHold } = require('../services/scheduling/rain-outdoor-hold');
  const fmtMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return (slot) => {
    if (!slot) return false;
    if (technicianId && String(slot.techId) !== String(technicianId)) return false;
    const startMin = timeToMin(slot.windowStart || slot.start_time);
    const endMin = startMin + duration;
    if (!isWholeHour(startMin)) return false;
    const day = shiftBounds(shiftOf(slot.techId, slot.date), dayStartMin, dayEndMin);
    if (startMin < day.openMin || endMin > day.closeMin) return false;
    if (selfServeNotice && !customerWindowAdmits({ startMin, endMin })) return false;
    if (slotBlockedBySelfServeRules({ selfServeNotice, serviceKey, serviceLabels, date: slot.date, startTime: fmtMin(startMin), now: today })) return false;
    if (!inTimeOfDay(fmtMin(startMin), timeOfDay)) return false;
    if (!makeRoomFunnelAllows(slot, offerFunnel, funnelSeedDate)) return false;
    if (outdoorHolds.length && slotBlockedByOutdoorHold(outdoorHolds, { date: slot.date, technicianId: slot.techId, startMin, endMin })) return false;
    return true;
  };
}

function makeRoomOutdoorServiceTypes({ serviceKey, serviceIdentity, serviceLabels }) {
  const id = serviceIdentity || {};
  const idName = id.name || id.service_type || id.serviceType || '';
  const idKey = id.catalogServiceKey || id.serviceKey || id.service_key || id.key || null;
  if (idName || idKey) {
    return [{ name: idName, serviceKey: idKey }];
  }
  if (Array.isArray(serviceLabels) && serviceLabels.length) {
    return serviceLabels.map((label) => ({ name: label, serviceKey: null }));
  }
  return serviceKey ? [{ name: serviceKey, serviceKey: null }] : [];
}

async function loadOutdoorHoldsForBookingMakeRoom({ serviceKey, serviceIdentity, serviceLabels, conn = db }) {
  const { loadOutdoorHoldsForBooking } = require('../services/scheduling/rain-outdoor-hold');
  const serviceTypes = makeRoomOutdoorServiceTypes({ serviceKey, serviceIdentity, serviceLabels });
  return loadOutdoorHoldsForBooking({ customerFacing: true, serviceTypes }, { conn });
}

function bookingMakeRoomPlacement({ lat, lng, duration, candidateExpectedMinutes, excludeServiceIds = [], lineRanking = null, conn = db }) {
  const scopeByTech = offerScopedByTechnician();
  const { violatesTravelGap } = require('../services/scheduling/travel-gap');
  return async (slot, shiftedServiceMinutes) => {
    const startMin = timeToMin(slot.windowStart || slot.start_time);
    const endMin = startMin + duration;
    const techId = slot.techId ?? slot.technician?.id ?? null;
    if (lineRanking && lineRanking.rankOf(techId) == null) return 'service_line';
    const rawAnchors = await loadPackingAnchors({ db: conn, dateFrom: slot.date, dateTo: slot.date, excludeServiceIds });
    const anchors = shiftPackingAnchors(rawAnchors, shiftedServiceMinutes)
      .filter((a) => !scopeByTech || a.technician_id == null || a.technician_id === techId);
    const occupied = anchors.map((a) => ({
      technician_id: a.technician_id,
      customer_id: a.customer_id,
      date: a.date,
      startMin: a.rawStartMin,
      endMin: a.rawEndMin,
      windowMinutes: a.rawEndMin - a.rawStartMin,
      expectedMinutes: a.expectedEndMin - a.rawStartMin,
      lat: a.lat,
      lng: a.lng,
      hold: a.hold,
    }));
    if (occupied.some((b) => startMin < b.endMin && endMin > b.startMin)) return 'page_collision';
    const expected = Number.isFinite(candidateExpectedMinutes) ? Math.min(candidateExpectedMinutes, duration) : duration;
    const candidateEntity = { startMin, endMin, lat, lng, windowMinutes: duration, expectedMinutes: expected };
    if (violatesTravelGap(candidateEntity, occupied, {
      arrivalGraceMinutes: travelGapArrivalGraceMinutes(),
      technicianId: techId,
      requireAssignedTech: true,
    })) return 'page_collision';
    return true;
  };
}

function buildMakeRoomCandidate({ hour, duration, serviceKey, offerLocationKey }) {
  const startMin = timeToMin(hour.start);
  const endMin = startMin + duration;
  const startTime = String(hour.start).slice(0, 5);
  const endTime = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
  const detour = Number.isFinite(hour.detourMin) ? hour.detourMin : 0;
  return {
    date: hour.date,
    ...dateLabels(hour.date),
    start_time: startTime,
    end_time: endTime,
    slot_sig: mintSlotOfferField({
      surface: 'booking',
      scopeId: '',
      serviceKey,
      locationKey: offerLocationKey,
      date: hour.date,
      startMinutes: startMin,
      technicianId: hour.techId || null,
      durationMinutes: duration,
      policy: MAKE_ROOM_OFFER_POLICY,
    }),
    make_room: true,
    start_label: minToTime12(startMin),
    end_label: minToTime12(endMin),
    detour_minutes: detour,
    reason: proximityReason(detour),
    technician_id: hour.techId || null,
    rank: 0,
    score: detour,
    idle_minutes: 0,
    stops_that_day: 1,
    [DRIVE_KNOWN]: Number.isFinite(hour.detourMin),
    startTime24: startTime,
    endTime24: endTime,
    start: minToTime12(startMin),
    end: minToTime12(endMin),
  };
}

async function orderedMakeRoomTechIds(technicianId, lineRanking) {
  let ids;
  if (technicianId) {
    ids = [String(technicianId)];
  } else {
    const { applyAssignable } = require('../services/technician-eligibility');
    const rows = await applyAssignable(db('technicians')).select('id');
    ids = rows.map((r) => String(r.id)).sort((a, b) => a.localeCompare(b));
  }
  if (!lineRanking) return ids;
  return ids
    .filter((id) => lineRanking.rankOf(id) != null)
    .sort((a, b) => lineRanking.rankOf(a) - lineRanking.rankOf(b) || a.localeCompare(b));
}

function runBookingMakeRoomSearch({
  targetStart, surface, excludeServiceIds, candidateMap, lat, lng, duration, candidateExpectedMinutes,
  prospectiveService, capabilityRows, zoneSlug, rangeFrom, rangeTo, admit, placement, technicianId, lineRanking,
}) {
  if (targetStart) {
    return verifyBookingMakeRoomTarget({
      date: rangeFrom, startTime: targetStart, lat, lng, duration, candidateExpectedMinutes,
      excludeServiceIds, prospectiveService, capabilityRows, zoneSlug, admit, placement, technicianId, lineRanking,
    });
  }
  const { findMakeRoomOffers } = require('../services/scheduling/booking-make-room');
  return findMakeRoomOffers({
    surface: surface || 'booking',
    includeSavingPass: true,
    excludeServiceIds,
    pool: [...candidateMap.values()].map((c) => ({ date: c.date, windowStart: c.start_time, techId: c.technician_id })),
    coords: { lat, lng },
    durationMinutes: duration,
    candidateExpectedMinutes,
    prospectiveService,
    capabilityRows,
    zoneSlug,
    dateFrom: rangeFrom,
    dateTo: rangeTo,
    admit,
    placement,
  });
}

async function verifyBookingMakeRoomTarget({
  date, startTime, lat, lng, duration, candidateExpectedMinutes, excludeServiceIds,
  prospectiveService, capabilityRows, zoneSlug, admit, placement, technicianId, lineRanking,
}) {
  const { verifyMakeRoomHour } = require('../services/scheduling/booking-make-room');
  const { makeRoomChainClash } = require('../services/slot-reservation')._internals;
  const startMin = timeToMin(startTime);
  if (!Number.isFinite(startMin)) return null;
  const techIds = await orderedMakeRoomTechIds(technicianId, lineRanking);
  for (const techId of techIds) {
    const proof = await verifyMakeRoomHour({
      conn: db,
      date,
      startMin,
      techId,
      durationMinutes: duration,
      point: { lat, lng },
      candidateExpectedMinutes,
      prospectiveService,
      capabilityRows,
      zoneSlug,
      excludeServiceIds,
      admit,
      placement,
      budgetMs: MAKE_ROOM_WAIT_MS,
    });
    if (!Array.isArray(proof?.moves) || !proof.moves.length) continue;
    const clash = typeof makeRoomChainClash === 'function'
      && await makeRoomChainClash(db, { payload: { date, techId, shiftMin: proof.shiftMin, moves: proof.moves } });
    if (!clash) return { date, start: startTime, techId, detourMin: 0 };
  }
  return null;
}

function canRunMakeRoomSlot(opts) {
  if (opts.noCustomerReads || opts.verifiedOnly || opts.lat == null || opts.lng == null) return false;
  const enabledSurface = opts.allowMakeRoom === true
    || (opts.allowMakeRoom !== false && MAKE_ROOM_SURFACES.has(opts.surface));
  if (!enabledSurface) return false;
  const { bookingMakeRoomMode } = require('../services/scheduling/booking-make-room');
  return bookingMakeRoomMode() === 'on' && !capacityEnabled();
}

// The page's own rules for an hour its free list lacks, for the booking move and for the driven route's hours.
function addedHourRules(opts, outdoorHolds) {
  const { duration, serviceKey, serviceIdentity, serviceLabels, lineRanking, technicianId, excludeServiceIds = [] } = opts;
  return {
    admit: bookingMakeRoomAdmit({
      today: opts.today, duration, config: opts.config, shiftOf: opts.shiftOf,
      selfServeNotice: opts.selfServeNotice, timeOfDay: opts.timeOfDay, technicianId,
      offerFunnel: opts.offerFunnel, funnelSeedDate: opts.funnelSeedDate || null, outdoorHolds, serviceKey, serviceLabels,
    }),
    placementWith: (ids) => bookingMakeRoomPlacement({
      lat: opts.lat, lng: opts.lng, duration, candidateExpectedMinutes: opts.candidateExpectedMinutes, excludeServiceIds: [...excludeServiceIds, ...ids], lineRanking,
    }),
    capabilityRows: bookingCapabilityRows({ serviceIdentity, serviceLabels }),
  };
}

// GATE_PICKER_ROUTE_OFFERS (scheduling/picker-route-offers.js): only a page that passes `routeOffers`.
function withDrivenHours(listed, routeOffers, opts) {
  return require('../services/scheduling/picker-route-offers').withPickerRouteOffers(listed, routeOffers, async () => ({
    ...addedHourRules(opts, await loadOutdoorHoldsForBookingMakeRoom(opts)),
    conn: db, routeDays: opts.routeDays, coords: { lat: opts.lat, lng: opts.lng }, durationMinutes: opts.duration, dateFrom: opts.rangeFrom, dateTo: opts.rangeTo,
    excludeServiceIds: opts.excludeServiceIds, technicianId: opts.technicianId,
    toCandidate: (hour) => omitInternalSlotKeys(buildMakeRoomCandidate({ hour, duration: opts.duration, serviceKey: opts.serviceKey, offerLocationKey: opts.offerLocationKey })),
  }));
}

async function maybeAddBookingMakeRoomSlot(opts) {
  if (!canRunMakeRoomSlot(opts)) return;
  const targetStart = opts.makeRoomTargetStart && opts.rangeFrom === opts.rangeTo
    ? String(opts.makeRoomTargetStart).slice(0, 5)
    : null;
  if (targetStart && opts.candidateMap.has(`${opts.rangeFrom}|${targetStart}`)) return;
  const excludeServiceIds = opts.excludeServiceIds || [];
  let timer;
  try {
    const outdoorHolds = await loadOutdoorHoldsForBookingMakeRoom({
      serviceKey: opts.serviceKey,
      serviceIdentity: opts.serviceIdentity,
      serviceLabels: opts.serviceLabels,
    });
    const { admit, placementWith, capabilityRows } = addedHourRules(opts, outdoorHolds);
    const result = await Promise.race([
      runBookingMakeRoomSearch({
        targetStart,
        surface: opts.surface,
        excludeServiceIds,
        candidateMap: opts.candidateMap,
        lat: opts.lat,
        lng: opts.lng,
        duration: opts.duration,
        candidateExpectedMinutes: opts.candidateExpectedMinutes,
        prospectiveService: bookingProspectiveService({ serviceKey: opts.serviceKey, serviceIdentity: opts.serviceIdentity, serviceLabels: opts.serviceLabels }),
        capabilityRows,
        zoneSlug: opts.zoneSlug,
        rangeFrom: opts.rangeFrom,
        rangeTo: opts.rangeTo,
        admit,
        placement: placementWith([]),
        technicianId: opts.technicianId,
        lineRanking: opts.lineRanking,
      }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), MAKE_ROOM_WAIT_MS); }),
    ]);
    const hour = targetStart ? result : result?.hours?.[0];
    if (!hour) return;
    const key = `${hour.date}|${String(hour.start).slice(0, 5)}`;
    if (!opts.candidateMap.has(key)) {
      opts.candidateMap.set(key, buildMakeRoomCandidate({ hour, duration: opts.duration, serviceKey: opts.serviceKey, offerLocationKey: opts.offerLocationKey }));
    }
  } catch (err) {
    logger.warn(`[booking-make-room] offer skipped: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

function callbackExpectedIdentityOf(callbackVisit) {
  return callbackVisit?.expectedIdentity || null;
}

function resolveMakeRoomCommitFlag(callbackVisit, signedMakeRoom) {
  return callbackVisit ? Boolean(callbackVisit.allowMakeRoom) : Boolean(signedMakeRoom);
}

function confirmOfferGrace(callbackVisit, slotDateStr, slotSig) {
  return callbackVisit
    ? (bookArrivalGraceOffersLive() ? bookArrivalGraceMinutes({ date: slotDateStr }) : 0)
    : slotOfferFieldGrace(slotSig);
}

function toDayBucketSlot(slot) {
  return {
    start_time: slot.start_time,
    end_time: slot.end_time,
    start_label: slot.start_label,
    end_label: slot.end_label,
    detour_minutes: slot.detour_minutes,
    reason: proximityReason(slot.detour_minutes),
    // Opaque identifiers the confirm step will replay
    technician_id: slot.technician_id,
    slot_sig: slot.slot_sig,
    rank: slot.rank,
    [ROUTE_FACTS]: routeFacts(slot),
    ...(slot.make_room ? { make_room: true } : {}),
    // Legacy aliases (existing BookingPage reads these)
    startTime24: slot.start_time,
    endTime24: slot.end_time,
    start: minToTime12(timeToMin(slot.start_time)),
    end: minToTime12(timeToMin(slot.end_time)),
  };
}

function verifyBookingOfferAuth({ callbackVisit, serviceKey, offerParams, slotSig }) {
  if (callbackVisit) {
    return { ok: true, signedMakeRoom: false, allowMakeRoomCommit: Boolean(callbackVisit.allowMakeRoom) };
  }
  if (!serviceKey) return { ok: false, signedMakeRoom: false, allowMakeRoomCommit: false };
  if (verifySlotOfferField({ ...offerParams, policy: bookOfferPolicyLive(slotSig) }, slotSig)) {
    return { ok: true, signedMakeRoom: false, allowMakeRoomCommit: false };
  }
  const { bookingMakeRoomMode } = require('../services/scheduling/booking-make-room');
  if (bookingMakeRoomMode() === 'on' && !capacityEnabled()
    && verifySlotOfferField({ ...offerParams, policy: MAKE_ROOM_OFFER_POLICY }, slotSig)) {
    return { ok: true, signedMakeRoom: true, allowMakeRoomCommit: true };
  }
  return { ok: false, signedMakeRoom: false, allowMakeRoomCommit: false };
}

function verifyMakeRoomOfferFallback({ serviceKey, offerParams, slotSig }) {
  if (!serviceKey) return false;
  const { bookingMakeRoomMode } = require('../services/scheduling/booking-make-room');
  return bookingMakeRoomMode() === 'on' && !capacityEnabled()
    && verifySlotOfferField({ ...offerParams, technicianId: offerParams.technicianId || null, policy: MAKE_ROOM_OFFER_POLICY }, slotSig);
}

async function maybeApplyBookingMakeRoom(trx, {
  allowMakeRoom, slotDateStr, slotStart, techId, duration, bookingLat, bookingLng,
  resolvedServiceType, serviceKey, config, expectedMinutes,
}) {
  if (!allowMakeRoom) return;
  const { bookingMakeRoomMode } = require('../services/scheduling/booking-make-room');
  if (bookingMakeRoomMode() !== 'on' || capacityEnabled() || !techId || bookingLat == null || bookingLng == null) {
    throw Object.assign(new Error('That time slot was just taken. Please pick another.'), { statusCode: 409, isOperational: true, code: 'SLOT_TAKEN' });
  }
  const serviceIdentity = resolvedServiceType ? { serviceType: resolvedServiceType } : null;
  const [shiftOf, routeDayZone, outdoorHolds] = await Promise.all([
    loadTechShifts(trx),
    resolveZoneRouteDaySlug({ lat: bookingLat, lng: bookingLng, conn: trx }),
    loadOutdoorHoldsForBookingMakeRoom({ serviceKey, serviceIdentity, conn: trx }),
  ]);
  const enforceSelfServe = true;
  const { applyMakeRoomAtConfirm } = require('../services/scheduling/booking-make-room-accept');
  const applied = await applyMakeRoomAtConfirm(trx, {
    date: slotDateStr,
    startTime: slotStart,
    techId,
    durationMinutes: duration,
    point: { lat: bookingLat, lng: bookingLng },
    candidateExpectedMinutes: expectedMinutes,
    prospectiveService: bookingProspectiveService({ serviceKey, serviceIdentity }),
    capabilityRows: bookingCapabilityRows({ serviceIdentity }),
    zoneSlug: routeDayZone,
    admit: bookingMakeRoomAdmit({ today: new Date(), duration, config, shiftOf, selfServeNotice: enforceSelfServe, technicianId: techId, outdoorHolds }),
    placement: bookingMakeRoomPlacement({ lat: bookingLat, lng: bookingLng, duration, candidateExpectedMinutes: expectedMinutes, conn: trx }),
  });
  if (!applied?.applied) {
    throw Object.assign(new Error('That time slot was just taken. Please pick another.'), { statusCode: 409, isOperational: true, code: 'SLOT_TAKEN' });
  }
}

function applySignedOfferPolicy(response, { mintSignedOffers, surface }) {
  if (mintSignedOffers !== false && !NON_REDEEMABLE_OFFER_SURFACES.has(surface)) {
    return response;
  }
  const omitSig = ({ slot_sig: _omitted, ...slot }) => slot;
  return {
    ...response,
    slots: (response.slots || []).map(omitSig),
    days: (response.days || []).map((day) => ({
      ...day,
      slots: (day.slots || []).map(omitSig),
    })),
  };
}

function shouldUseCapacityFanOut(noCustomerReads) {
  return capacityEnabled() && !noCustomerReads;
}

function loadOfferFunnelIfAllowed({ noCustomerReads, slots, address, city, customerCity, dateFrom, dateTo, conn }) {
  if (noCustomerReads || !slots?.length) return Promise.resolve(null);
  return offerFunnelView({ address, city, customerCity, dateFrom, dateTo, conn });
}

function routeCheckSurfaceFor(surface, noCustomerReads) {
  return noCustomerReads ? null : surface;
}

async function buildBookingAvailability({ lat, lng, duration, rangeFrom, rangeTo, config, today, timeOfDay = 'any', expandOpenDays = false, excludeServiceIds = [], routeCheckServiceId, serviceKey = '', serviceIdentity = null, preferServiceIdentity, selfServeNotice = false, rankProfile, capacityPlacement, bookArrivalGrace, surface, allowMakeRoom, makeRoomTargetStart, serviceLines, bestSlotCount, technicianId, zoneFunnelAddress, zoneFunnelCity = null, zoneFunnelCustomerCity, paidLookups, noCustomerReads = false, crew, verifiedOnly, mintSignedOffers, includeVoiceAreaCue, routeOffers }) {
  config = applySchedulingPolicy(config);
  // Service-line map LIVE (GATE_SERVICE_LINE_MAP=live): null (no query) unless the
  // caller names `serviceLines`, the gate is live and a line has a technician set.
  const lineRanking = await loadLineOfferRanking(serviceLines, { lat, lng }, { strict: verifiedOnly === true });
  // The signed-offer policy tag for this build (minted inside addCandidate
  // below; createSelfBooking verifies with the same mapping). An offer built
  // with mid-route insertion carries it, so a GATE_BOOK_CAPACITY_COMMIT /
  // GATE_SCHEDULING_CAPACITY flip during the offer's 45-minute lifetime fails
  // the signature instead of confirming under the wrong policy (Codex round 2
  // P1 on PR #5231).
  //
  // Online-booking arrival grace (GATE_BOOK_ARRIVAL_GRACE, owner-approved
  // 2026-09-29): `bookArrivalGrace` is an explicit per-caller opt-in (only the
  // REDEEMABLE /book surfaces whose own commit is createSelfBooking pass it:
  // /availability, /find-slots, capture-intent revalidation, public
  // re-service, inspection booking — never the phone agent, whose commit
  // keeps end-of-day-only, nor public reschedule, whose rebooker commit still
  // runs the strict travel probe). It takes effect only with mid-route
  // insertion (capacityPlacement) AND the gate live. A graced build signs the
  // BOOK_ARRIVAL_GRACE_OFFER_POLICY tag instead of the insertion tag, and
  // each slot carries the exact grace that justified it (see addCandidate).
  // Grace mode only when SOME date in the range has a positive grace (grace
  // 0 everywhere — env unset/0 — is byte-identical to the gate being off:
  // same packing, same policy tag, same token). Per-date zero grace (a
  // same-day pick) is handled per slot below via slotGrace.
  const graceBuild = bookArrivalGrace === true && capacityPlacement === true && bookArrivalGraceOffersLive()
    && (bookArrivalGraceMinutes({ date: rangeFrom }) > 0 || bookArrivalGraceMinutes({ date: rangeTo }) > 0);
  // Per-slot policy tag (see addCandidate): grace tag only where the slot's
  // own grace is positive, else the insertion tag /confirm computes for a
  // zero-grace date.
  const offerPolicyFor = (slotGrace) => bookOfferPolicy({ insertion: capacityPlacement, graceLive: slotGrace > 0 });
  // addCandidate's customerWindowAdmits() call defaults dayEndMinutes to
  // currentDayEndMinutes() — read from
  // scheduling/customer-windows.js's shared, 60s-TTL cache. Unlike
  // estimate-slot-availability.js and slot-reservation.js (which both
  // explicitly warm it before relying on it), this file never had to before
  // customerWindowAdmits existed — its own day-end bound always came
  // straight from the freshly-loaded `config` above. Warm it here too, so a
  // reconfigured booking_config.day_end can't leave this
  // offer generator on a stale or never-initialized cached value while
  // validateBookingSlotGeometry (the commit-side check in this same file)
  // reads a fresh config row on every request — the exact offer/commit
  // parity break this predicate exists to prevent (push-audit P1 on #4663).
  await refreshCustomerBookingWindowConfig();
  // Rain chips: kick off ONE bounded office-point daily outlook so it overlaps
  // the slot computation; stamped onto days/slots just before the return.
  // Bounded + cached + fail-open in the service (null → nothing stamped); the
  // extra .catch is belt-and-braces — weather decoration must never break or
  // delay availability. `paidLookups: false` (availabilityForPin's read-only
  // caller) reads no forecast at all: the service's backup is the paid
  // Open-Meteo key.
  const rainOutlookPromise = paidLookups !== false
    ? readRainOutlook()
    : null;

  // Rain ranking: a tier per candidate just before the sort (including online
  // re-service links, owner 2026-12-14). The booking's rain fit and the
  // forecast are read only once a candidate inside the next 3 dates exists.
  // Today's order with `paidLookups: false`, or on any failure.
  const serviceLabels = normalizeBookingServiceKeys(serviceKey).map(key => BOOKING_FUNNEL_SERVICE_LABELS[key]);
  const rainRank = startCustomerRainRank({
    serviceIdentity, serviceLabels, excludeServiceIds, lat, lng, today, skip: paidLookups === false, db,
  });

  const candidateExpectedMinutes = await bookingExpectedMinutes(
    db,
    serviceKey,
    duration,
    serviceIdentity,
    preferServiceIdentity,
  );
  // Zone route days (GATE_ZONE_ROUTE_DAYS, owner ruling 2026-09-29): a
  // self-serve caller resolves the request's zone FROM COORDINATES (not city
  // text — 'North Venice' / 'Northport' are not in service_zones.cities) so
  // find-time can lift the detour cap on that zone's route day. Null (and no
  // db call at all) with the gate off; the phone agent (selfServeNotice
  // false) never asks.
  const zoneSlug = selfServeNotice ? await resolveZoneRouteDaySlug({ lat, lng, conn: db }) : null;
  // The route check and the driven hours below judge the same technician-days: each day is read once for this list
  // (route-days.js), and for a page that asks for driven hours the reads start now, beside the search.
  const routeDays = createRouteDays({
    conn: db, dateFrom: rangeFrom, dateTo: rangeTo, start: Boolean(routeOffers) && pickerRouteOffersOn(),
  });
  const result = await findAvailableSlots({
    lat,
    lng,
    zoneSlug,
    durationMinutes: duration,
    serviceTypes: serviceLabels,
    serviceIdentity,
    // This booking's own expected-minutes credit — the same number the
    // mirror below and the commit probe use (offer/commit parity).
    expectedMinutes: candidateExpectedMinutes,
    // Packed ends (owner bug report 2026-09-23): capacity-mode results are
    // packed inside find-time (no `insertion` to key off here), and
    // unassigned committed visits anchor the route (push-audit P1).
    packEnds: true,
    // capacityPlacement is the estimate picker's existing flag
    // (estimate-slot-availability.js): it both allows inserting the new
    // visit BETWEEN a day's existing stops (not only appended after the
    // stored route order) and skips find-time's conservative_travel
    // no-traffic fallback probe, because the estimate accept commit
    // re-verifies with live traffic and persists the certified order.
    // Owner 2026-09-28: only a caller here whose OWN commit is
    // createSelfBooking, and only while GATE_BOOK_CAPACITY_COMMIT is live,
    // may pass it too — that commit re-verifies with traffic
    // (verifyArrivalCapacity) and persists the certified route order
    // (persistBookCapacityOrder), so an inserted offer it confirms is
    // exactly what gets saved. A caller whose commit does NOT persist a
    // route order (public reschedule — rebooker.js clears route_order on a
    // move; the voice agent — relay-booking.js inserts with no route_order)
    // must never pass this — an inserted offer there would commit as an
    // unnumbered stop sorted after the route, not at the position it was
    // offered at — so it stays append-only and omits capacityPlacement.
    capacityPlacement,
    // packCapacityEnds' /book mode (GATE_BOOK_ARRIVAL_GRACE): pack against
    // BOTH route neighbours under the exact rule the mirror in addCandidate
    // below applies, so find-time and /book agree. False (ignored) for every
    // build without the gate/opt-in — byte-identical to before.
    bookArrivalGrace: graceBuild,
    dateFrom: rangeFrom,
    dateTo: rangeTo,
    // Travel gap (GATE_SLOT_TRAVEL_GAP): customer-facing turnaround buffer
    // against neighbouring stops; 0 when the gate is off.
    bufferMinutes: customerFacingBufferMinutes(),
    // Relocating an existing visit (public self-reschedule): drop its own row
    // from the occupied-route set so it doesn't block the slot it's moving
    // out of. Default [] = identical behavior for every other caller.
    excludeServiceIds,
    dayStartHour: parseInt((config.day_start || '08:00').split(':')[0]),
    dayEndHour: parseInt((config.day_end || '18:00').split(':')[0]),
    // Capacity mode's shared shift starts at 08:00 for every caller; only
    // the self-serve HTTP surfaces (this file's /availability, /find-slots
    // and capture-intent revalidation; reschedule-public.js; reservice-public.js
    // — the exact set that sets selfServeNotice) are bound to the documented
    // customer grid (09:00-17:00, docs/public-route-contracts.md). The
    // voice-agent callers (relay-tools.js, relay-booking.js) leave
    // selfServeNotice unset, same as they leave the notice window unset —
    // phone bookings follow the full 8am-6pm business-hours shift, matching
    // call-recording-processor.js's own sanity bound (Codex r3 P0 on #4663).
    customerFacing: selfServeNotice,
    // Waves works weekends (Sat AND Sun) — the estimate slot flow already
    // offers Sundays (estimate-slot-availability defaults includeWeekends:true).
    // find-time's legacy default drops Sundays, which silently hid every Sunday
    // from the self-booking funnel and the Waves AI search: on a Saturday
    // "this weekend"/"tomorrow" both resolve to Sunday and dead-ended with a
    // "no open window" message despite real weekend availability. Match the
    // estimate flow so both booking surfaces offer the same days.
    includeWeekends: true,
    // Display selection happens only after every feasible day is evaluated.
    topN: Number.MAX_SAFE_INTEGER,
    // One technician's days only (reschedule-public.js keeps the visit's technician);
    // unset for every other caller = every assignable technician, as before.
    technicianId,
    // Road lookups (find-time travelAllowance): `paidLookups: false` buys none. Only
    // availabilityForPin's read-only caller passes it (the hourly route check's slot-rule
    // decision); unset for every other caller = the shared allowance, as before.
    providerTravel: paidLookups,
    // Practice line boundary: skip all `customers` joins/reads when true.
    noCustomerReads: noCustomerReads === true,
    // An unreadable closed-day list (find-time's blackout read) throws for a caller that
    // counts openings (availabilityForPin `verifiedOnly`), as for the nightly dispatch
    // search; every other caller fails open (closed days offered), as before.
    strictBlackout: verifiedOnly === true,
  });

  // Slot rules come from the shared bookingSlotWindow derivation so the
  // /confirm commit path enforces exactly what is offered here.
  const { slotGridMinutes, dayStartMin, dayEndMin } = bookingSlotWindow(config);
  // GATE_TECH_SHIFT_HOURS (technician-eligibility.js shiftBounds): each
  // technician's shift for a date. The finder holds its own starts inside
  // the shift; the hours this builder adds itself (an open day's block, a
  // gap's later hours, a start snapped to the grid) are held to it in
  // addCandidate. Gate off: no read, and every day keeps its own bounds.
  const shiftOf = await loadTechShifts(db);
  // Offer must mirror the /confirm commit gate (the #2704 estimate-surface
  // rule, filterCollidingSlots' dead-end-loop incident): createSelfBooking
  // blocks on unassigned zone rows and live customer-NULL estimate holds,
  // but find-time's occupied set is per-tech — technician_id-NULL rows and
  // techless holds never occupied anything, so /book kept re-offering a
  // slot every tap on which 409'd. Post-filter candidates against the
  // shared tech-blind occupancy set (one active tech: ANY overlap is the
  // commit gate's superset — tech-backed rows are already excluded by
  // find-time, so re-dropping them is idempotent; over-filtering is
  // acceptable, a new 409 source is not). Degrades soft: on query failure
  // serve unfiltered rather than serving nothing — the commit gate still
  // owns correctness.
  let occupiedByDate = null;
  try {
    // Same shared anchor set find-time.js and availability.js now read
    // (packing-geometry.js, Codex r5 structural fix) — always loaded WITH
    // coords/allocation-expanded spans, gate-independent, so this mirror
    // never drifts from what the two pickers already anchored their own
    // packed bounds against. Only the travel-gap PREDICATE below stays
    // gated (violatesTravelGap itself returns false when the gate is off);
    // the anchor load is no longer where that gate lives (GH codex #3803
    // r2 P2's dark-scan optimization is superseded by the shared loader).
    const anchors = await loadPackingAnchors({ dateFrom: rangeFrom, dateTo: rangeTo, excludeServiceIds, noCustomerReads: noCustomerReads === true });
    occupiedByDate = new Map();
    for (const anchor of anchors) {
      const row = {
        technician_id: anchor.technician_id,
        customer_id: anchor.customer_id,
        date: anchor.date,
        startMin: anchor.rawStartMin,
        endMin: anchor.rawEndMin,
        windowMinutes: anchor.rawEndMin - anchor.rawStartMin,
        expectedMinutes: anchor.expectedEndMin - anchor.rawStartMin,
        lat: anchor.lat,
        lng: anchor.lng,
        // A live hold never shadows a committed neighbour (travel-gap.js's
        // isHoldStop/travelGapConflicts) — without this, isHoldStop's
        // `stop.hold != null` check sees undefined (not explicitly false)
        // and falls through to a reservation_expires_at heuristic this row
        // never carries, so every anchor here (Codex push-audit P1 on r6)
        // silently read as a full committed block instead.
        hold: anchor.hold,
      };
      if (!occupiedByDate.has(row.date)) occupiedByDate.set(row.date, []);
      occupiedByDate.get(row.date).push(row);
    }
  } catch (occErr) {
    // A caller that counts openings (availabilityForPin `verifiedOnly`) never counts an unfiltered list.
    if (verifiedOnly) throw new Error(`occupancy mirror unread: ${occErr.message}`);
    logger.warn(`[booking] availability occupancy filter unavailable — serving unfiltered slots: ${occErr.message}`);
    occupiedByDate = null;
  }

  const fmt = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  // Location scope for every offer this build signs — the exact coords the
  // slot computation ran on, on the public rounding grid. Callers that mint
  // redeemable offers (/availability, /find-slots) also pass the normalized
  // serviceKey; callers that never redeem (capture-intent revalidation,
  // reschedule/voice lookups) leave it '' and their sigs can't clear the
  // /confirm gate, which re-derives a non-empty funnel key.
  const offerLocationKey = bookingOfferLocationKey(lat, lng);
  const candidateMap = new Map();
  const reserviceRankActive = reserviceRankIsActive(rankProfile);
  // Gate off (and every non-reservice caller): the first — lowest raw score —
  // technician to claim a date+time keeps it, exactly as before. With the
  // re-service profile live, a later technician whose ADJUSTED score is lower
  // (e.g. a packed day beating an empty one at the same start) displaces it,
  // so the empty-day penalty applies before this dedupe, not after.
  const keepsFirstClaim = (existing, slot, startMin) => keepsClaimedSlot(existing, reserviceRankActive, slot, startMin);
  // Line map LIVE: a gap technician's slot never displaces the home technician's
  // at a date+start both have (rank 0 everywhere when the map is not in play).
  const claimedLineRank = new Map();
  const claimSlot = (key, candidate, lineRank = 0) => {
    const existing = candidateMap.get(key);
    if (existing && !claimDisplaces(candidate, existing, lineRank, claimedLineRank.get(key))) return;
    claimedLineRank.set(key, lineRank);
    candidateMap.set(key, candidate);
  };

  const addCandidate = (slot, startMin) => {
    const endMin = startMin + duration;
    if (!isWholeHour(startMin)) return;
    if (slotOutsideShiftBounds(shiftBounds(shiftOf(slot.technician.id, slot.date), dayStartMin, dayEndMin), startMin, endMin)) return;
    // The documented public grid (09:00-17:00) is narrower than dayStartMin
    // (08:00, this file's own day-start default — matched to the voice
    // agent's 8am-6pm business-hours bound, call-recording-processor.js) —
    // self-serve callers only (selfServeNotice, same split as the notice
    // window below): an idle route's earliest-feasible
    // 08:00 candidate must not reach a self-serve surface just because it
    // clears dayStartMin. Voice-agent callers keep the full shift (Codex r4
    // P0 on #4663 — capacity mode's own generator already applies this via
    // customerFacing; this closes the identical gate-off leak).
    if (selfServeNotice && violatesSelfServeNotice({ date: slot.date, startTime: fmt(startMin) }, today)) return;
    if (selfServeNotice && slotOutsideCustomerPolicy({ startMin, endMin, serviceKey, serviceLabels, date: slot.date, startTime: fmt(startMin), now: today })) return;
    // Commit-gate occupancy mirror (see the fetch above). Overlap semantics
    // match the gate's SQL predicate (half-open: back-to-back windows touch
    // without clashing). Also covers cleanBookingStart snaps that would land
    // a candidate on a window find-time validated around.
    let idleMinutes = 0;
    // The arrival grace THIS slot is offered under (0 = strict): GATE_BOOK_
    // ARRIVAL_GRACE builds only. The simulation's own arrival delay for the
    // slot must be within it — createSelfBooking's verifyArrivalCapacity
    // enforces the same bound at commit, so a slot delayed past it is never
    // offered (offer/commit parity).
    const slotGrace = bookSlotGrace(graceBuild, slot);
    let usedArrivalGrace = false;
    if (occupiedByDate) {
      // Technician scope of the mirror: capacity mode always scopes the offer (today's
      // behavior, gate off or on); GATE_MULTI_TECH_CONFIRM alone (techScopedConfirmActive,
      // occupancy.js) now scopes it in hour mode too, so two technicians can hold the same
      // hour. The confirm probes below scope on the gate alone, so an offered slot commits.
      const scopeByTech = offerScopedByTechnician();
      const dayOccupied = (occupiedByDate.get(slot.date) || []).filter(row => !scopeByTech
        || row.technician_id == null || row.technician_id === slot.technician.id);
      if (dayOccupied && dayOccupied.some((b) => startMin < b.endMin && endMin > b.startMin)) return;
      // Travel-gap mirror (GATE_SLOT_TRAVEL_GAP): the commit gate's
      // findConflictingVisits `travel` probe rejects a window that merely
      // touches a stop across a real drive; drop it here so it is never
      // offered. Same soft-degrade as the overlap mirror (no map → skip).
      // GATE_BOOK_ARRIVAL_GRACE builds judge it with book-arrival-grace.js's
      // bookGapAdmits instead — the SAME rule createSelfBooking's commit
      // probe applies (bookClashesWaivable) — which waives ONLY the buffer
      // against the previous assigned committed stop, within grace.
      const mirrorExpectedMinutes = capExpectedMinutesWithRamp(candidateExpectedMinutes, slot.ramp_extra_minutes, duration);
      const candidateEntity = { startMin, endMin, lat, lng, windowMinutes: duration, expectedMinutes: mirrorExpectedMinutes };
      const verdict = travelGapMirrorVerdict({ graceBuild, slot, slotGrace, candidateEntity, dayOccupied });
      if (verdict.refused) return;
      usedArrivalGrace = verdict.usedGrace;
      idleMinutes = idleMinutesAgainst(dayOccupied, startMin, endMin, { lat, lng, durationMinutes: duration, expectedMinutes: mirrorExpectedMinutes });
    }
    const startTime = fmt(startMin);
    if (!inTimeOfDay(startTime, timeOfDay)) return;
    // Graced candidates keep per-tech keys until after applyRouteCheck so a
    // failing graced tech never hides a strict-valid or certified alternate tech.
    const key = candidateSlotKey(slot, startTime, usedArrivalGrace);
    // result.slots is score-sorted, so the first candidate to claim a date+time
    // is the most route-efficient one — keep it (claimSlot: re-service profile).
    if (keepsFirstClaim(candidateMap.get(key), slot, startMin)) return;
    const labels = dateLabels(slot.date);
    const slotLineRank = lineRankOf(lineRanking, slot);
    claimSlot(key, tagGracedCandidate({
      date: slot.date,
      ...labels,
      start_time: startTime,
      end_time: fmt(endMin),
      // Signed offer (booking-audit rounds 2+3): /confirm requires this exact
      // (service, location, date, start, technician, duration) tuple back with
      // a live HMAC — see utils/slot-offer-token.js. The client passes it
      // through as-is; serviceKey + locationKey bind the request context the
      // slots were computed FOR, so an offer fetched for one address/service
      // can't confirm another. `policy` (offerPolicyFor, per slot grace)
      // additionally binds THIS build's insertion policy into the HMAC —
      // Codex round 2 P1 on PR #5231.
      slot_sig: mintSlotOfferField({
        surface: 'booking',
        scopeId: '',
        serviceKey,
        locationKey: offerLocationKey,
        date: slot.date,
        startMinutes: startMin,
        technicianId: slot.technician.id || null,
        durationMinutes: duration,
        policy: offerPolicyFor(slotGrace),
        // The exact grace that justified this offer (0 → the unchanged
        // `<exp>.<sig>` field; > 0 → `<exp>.<grace>.<sig>`, HMAC-bound) so the
        // commit enforces the value the offer used, never a live re-read.
        arrivalGrace: slotGrace,
      }),
      start_label: minToTime12(startMin),
      end_label: minToTime12(endMin),
      detour_minutes: slot.detour_minutes, [DRIVE_KNOWN]: driveKnown(slot, occupiedByDate),
      reason: proximityReason(slot.detour_minutes),
      technician_id: slot.technician.id,
      rank: slot.rank,
      score: slot.score,
      ...blockRankFields(slot, startMin),
      idle_minutes: idleMinutes,
      // Carried for the re-service rank profile's empty-day penalty
      // (reserviceAdjustedScore) — otherwise unused by any other caller.
      // reserviceStopsThatDay corrects for capacity mode's per-technician
      // blind spot (see its own doc comment); a single function call adds
      // no branching to this already-at-ceiling function.
      stops_that_day: reserviceStopsThatDay(occupiedByDate, slot.date, slot.stops_that_day, slot.technician.id),
      startTime24: startTime,
      endTime24: fmt(endMin),
      start: minToTime12(startMin),
      end: minToTime12(endMin),
    }, usedArrivalGrace, slotLineRank), slotLineRank);
  };

  // The far-south funnel's zone days (zoneFunnelAddress), read before the claims: per truck, a truck on another
  // truck's zone day never claims a start, so the zone truck keeps each start it has. Null = no funnel.
  const offerFunnel = await loadOfferFunnelIfAllowed({
    noCustomerReads, slots: result.slots, address: zoneFunnelAddress, city: zoneFunnelCity, customerCity: zoneFunnelCustomerCity,
    dateFrom: rangeFrom, dateTo: rangeTo, conn: db,
  });
  const findTimeSlots = dropOtherTruckDays(result.slots || [], offerFunnel || {}, (slot) => slot?.technician?.id);
  // A graced build never offers a slot whose simulated arrival delay is past
  // its grace (bookSlotGrace's -1): verifyArrivalCapacity would refuse it at
  // confirm. Ungraced builds pass every slot through untouched.
  const offerSlots = orderByLineRank(crewSlots(graceBuild ? findTimeSlots.filter((slot) => bookSlotGrace(graceBuild, slot) >= 0) : findTimeSlots, crew), lineRanking);
  for (const slot of offerSlots) {
    if (shouldUseCapacityFanOut(noCustomerReads)) {
      // Capacity evaluates each start against the whole route and live blocks.
      // Never synthesize additional hours from an otherwise empty route.
      addCandidate(slot, timeToMin(slot.start_time));
    } else if (expandOpenDays && (slot.stops_that_day || 0) === 0) {
      // Open day (no stops yet for this tech) — offer the whole block of hourly
      // windows so the customer can pick any time, not just the gap's earliest
      // start. These carry the gap's (large) detour, so they read as
      // "Available time slot" and keep the day flagged not-nearby.
      for (const win of OPEN_DAY_WINDOWS) addCandidate(slot, timeToMin(win));
    } else {
      // Route scoring returns minute-level travel offsets; customers see clean windows.
      const rawStartMin = timeToMin(slot.start_time);
      const firstStartMin = cleanBookingStart(rawStartMin, slot, dayStartMin, slotGridMinutes);
      // latest_start_min bounds the fan-out to starts whose end still clears
      // the drive to the next stop. Fallback to the single snapped start
      // only when the bound is absent (defensive: a caller-mocked or cached
      // slot without the field).
      const lastStartMin = Number.isFinite(slot.latest_start_min)
        ? slot.latest_start_min
        : firstStartMin;
      if ((slot.stops_that_day || 0) > 0) {
        // Packed-ends only (owner bug report 2026-09-23): a gap bordered by
        // a real stop offers ONLY the packed position(s) against that stop
        // — earliest (right after the previous stop) when insertion.after
        // is a real stop, latest (right before the next stop, snapped DOWN
        // to the grid) when insertion.before is a real stop — instead of
        // every grid-aligned hour in between. That full fan-out is exactly
        // the hole-making mid-gap offer the report describes: a 9 AM pick
        // on a day whose first stop is noon leaves a 2-3 hour hole while
        // the packed 11 AM sits lower in score-only ranking. A middle gap
        // (both sides real stops) offers both ends, one candidate when they
        // coincide. No fallback fan-out when the packed position collides
        // with occupancy — that gap simply offers nothing, same as
        // find-time's own packEnds rule (scheduling/find-time.js).
        const wantEarliest = !!slot.insertion?.after_stop_id;
        const wantLatest = !!slot.insertion?.before_stop_id;
        const latestGridStart = Math.floor(lastStartMin / slotGridMinutes) * slotGridMinutes;
        const starts = new Set();
        if (wantEarliest && firstStartMin <= lastStartMin) starts.add(firstStartMin);
        if (wantLatest && latestGridStart >= firstStartMin) starts.add(latestGridStart);
        if (!wantEarliest && !wantLatest && firstStartMin <= lastStartMin) starts.add(firstStartMin);
        for (const startMin of [...starts].sort((a, b) => a - b)) addCandidate(slot, startMin);
      } else {
        // Open day (no committed stops at all): fan out every grid-aligned
        // start the gap can hold, not just the earliest — find-time's
        // single-candidate-per-gap legacy shape combined with an hour-snap
        // landing on an occupied hour otherwise
        // silently discarded the gap's genuinely free later hours (2026-08-05
        // field report). No neighbouring stop exists to create a hole
        // against, so every hour is an equally valid pick.
        for (let startMin = firstStartMin; startMin <= lastStartMin; startMin += slotGridMinutes) {
          addCandidate(slot, startMin);
        }
      }
    }
  }
  const stampedCandidates = (await rainRank.stamp([...candidateMap.values()])).sort(compareRankedSlots);
  // GATE_CUSTOMER_ROUTE_CHECK (customer-route-check.js): null with the gate
  // off or no surface named, and nothing below runs.
  const routeCheck = routeCheckPlan({ routeDays, surface: routeCheckSurfaceFor(surface, noCustomerReads), lat, lng, duration, excludeServiceIds, today, floor: !crew, verifiedOnly, serviceIdentity, serviceLabels, serviceKey, routeCheckServiceId });
  // South-zone day funnel (GATE_SOUTH_ZONE_DAY_FUNNEL), opt-in per caller with the address text
  // (the lead assessment link): the pool narrows BEFORE the customer route check, as on the estimate page.
  const funneledCandidates = await funnelOfferPool(stampedCandidates, offerFunnel, { routeDaySlug: zoneSlug, conn: db });
  // Practice line (noCustomerReads=true) must never read customers via route check: drop uncertified graced slots.
  const { routeCandidates, effectiveFunneled } = await applyRouteCheckWithFunnelFallback({ routeCheck, offerFunnel, zoneSlug, stampedCandidates, funneledCandidates, surface, noCustomerReads, confirmArgs: { routeDays, lat, lng, duration, excludeServiceIds, today, serviceIdentity, serviceLabels, serviceKey, surface, routeCheckServiceId } });
  const funnelSeedDate = resolveMakeRoomFunnelSeedDate(offerFunnel, effectiveFunneled);
  const addedHours = {
    allowMakeRoom, makeRoomTargetStart, surface, noCustomerReads, verifiedOnly, lat, lng, duration, rangeFrom, rangeTo, excludeServiceIds, offerFunnel, funnelSeedDate,
    routeDays, zoneSlug, serviceKey, serviceIdentity, serviceLabels, candidateExpectedMinutes, config, today, shiftOf, selfServeNotice, timeOfDay, technicianId, offerLocationKey, lineRanking,
  };
  const mrMap = await withDrivenHours(dedupeBestByStart(routeCandidates), routeOffers, addedHours);
  await maybeAddBookingMakeRoomSlot({ ...addedHours, candidateMap: mrMap });
  const candidates = await rainRank.applyMakeRoom([...mrMap.values()]);
  const totalFeasible = result.total_feasible || 0;
  const { slots: curatedSlots, bestFitByDate, rankProfileFields } = applyReserviceProfile({
    rankProfile, candidates, today, totalFeasible, bestSlotCount,
  });

  // Group slots by date, anonymize tech, add reason + best_fit flag, dedupe (one slot per day+start)
  const byDate = new Map();
  for (const slot of candidates) {
    const key = slot.date;
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key).push(toDayBucketSlot(slot));
  }

  // Sort each day's slots chronologically; mark best_fit on the single globally-top-ranked slot per day
  const days = [];
  for (const [date, slots] of byDate.entries()) {
    slots.sort((a, b) => a.start_time.localeCompare(b.start_time));
    // bestFitByDate (applyReserviceProfile) maps this date to the winning
    // candidate's slot_sig — a stable, unique-per-candidate key — so
    // is_best_fit never depends on a mutated `rank` field (Codex r2 P2 on
    // #4926). Byte-identical to the legacy `s.rank < acc.rank` reduce for
    // every non-reservice caller.
    const bestSig = bestFitByDate.get(date);
    const labels = dateLabels(date);
    // Keep every feasible start for selection and confirmation; recommendations
    // remain curated separately. Route proximity is a per-slot fact.
    const daySlots = slots.map(s => ({ ...s, is_best_fit: s.slot_sig === bestSig, nearby: s.detour_minutes != null && s.detour_minutes <= NEARBY_DETOUR_MINUTES }));
    days.push({
      date,
      ...labels,
      nearby: daySlots.some(s => s.nearby),
      slots: daySlots,
    });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));

  // Stamp the daily rain chance (gate on + outlook resolved only — otherwise
  // nothing is added and the payload is byte-identical to today). Day objects
  // AND their slots carry it: /book reads day.rainChance on the day list, the
  // rescheduler (which consumes these days/slots verbatim) reads both.
  const rainOutlook = rainOutlookPromise ? await rainOutlookPromise : null;
  if (rainOutlook) {
    const stampRain = (target, date) => {
      const chance = rainOutlook[date]?.rainChance;
      if (Number.isFinite(chance)) target.rainChance = chance;
    };
    for (const day of days) {
      stampRain(day, day.date);
      for (const s of day.slots) stampRain(s, day.date);
    }
    for (const s of curatedSlots) stampRain(s, s.date);
  }

  const response = {
    // stops_that_day is internal ranking state (reserviceAdjustedScore) —
    // strip it here so every caller's payload shape stays byte-for-byte
    // identical to before this field existed.
    // rain_tier is internal ranking state too (customer-rain-rank.js); a
    // tier above 0 rides out as display_tier, which the picker sorts by
    // first (it re-sorts this list by nearby, then rank).
    slots: curatedSlots.map(({ score, startTime24, endTime24, start, end, stops_that_day, rain_tier, ...slot }) => withVoiceAreaCue(withDisplayTier(slot, rain_tier), occupiedByDate, includeVoiceAreaCue)),
    days,
    nearby: days.some(d => d.nearby),
    total_feasible: totalFeasible,
    ...rankProfileFields,
  };
  detachVoiceRouteCheck(routeCheck, stampedCandidates);
  return applySignedOfferPolicy(response, { mintSignedOffers, surface });
}

// The /book funnel's default offer window — anchored to ET calendar days so it
// doesn't shift by a day between 8 PM ET and midnight UTC — and the 90-day
// horizon a caller-supplied range is clamped to.
function bookingOfferWindow(config, today) {
  return {
    minDate: etDateString(addETDays(today, config.advance_days_min ?? 0)),
    maxDate: etDateString(addETDays(today, MAX_BOOKING_HORIZON_DAYS)),
    defaultTo: etDateString(addETDays(today, config.advance_days_max ?? 14)),
  };
}

// The jobs ('general.general_pest', 'lawn.lawn_care', ...; technician-skills.js) a /book
// funnel serviceKey ('pest_control', 'pest_control+lawn_care') covers, unique, or the line
// itself for a service that fits no job; null unless the line map is LIVE and the key names a line.
function funnelServiceLines(serviceKey) {
  const { lineMapLive } = require('../services/scheduling/line-technician');
  if (!lineMapLive()) return null;
  const { categoryForCatalogCategory } = require('../services/auto-dispatch/service-category');
  const { skillNeeds } = require('../services/technician-skills');
  const lineOf = (key) => (Object.prototype.hasOwnProperty.call(BOOKING_FUNNEL_SERVICE_LINES, key)
    ? BOOKING_FUNNEL_SERVICE_LINES[key]
    : categoryForCatalogCategory(BOOKING_FUNNEL_SERVICE_CATEGORIES[key]));
  const lines = normalizeBookingServiceKeys(serviceKey)
    .map((key) => ({ line: lineOf(key), serviceKey: BOOKING_FUNNEL_SERVICE_CATALOG_KEYS[key], serviceType: BOOKING_FUNNEL_SERVICE_LABELS[key] }))
    .filter(({ line }) => line)
    .map((service) => skillNeeds(service)[0]);
  return lines.length ? [...new Set(lines)].sort() : null;
}

// The /book funnel's offer builder — GET /availability, POST /find-slots and
// the texting AI's OPEN TIMES (availabilityForExistingCustomer) all offer
// through it, so an offer and its later createSelfBooking commit come from
// one finder. Self-serve surface: the notice window is enforced (owner ruling
// 2026-09-23). /confirm's commit for this funnel is createSelfBooking, which
// (while bookInsertionOffersLive() is live) re-verifies with traffic and
// persists the certified route order — see the comment on capacityPlacement
// inside buildBookingAvailability. The minted offer carries a signed policy
// tag either way, so a gate flip between this mint and /confirm can't be
// redeemed under the wrong policy.
async function buildFunnelAvailability(args) {
  // Service-line map LIVE: the funnel service's lines, so /availability, /find-slots, the
  // capture-intent revalidation and both pin readers offer (and re-check) one technician set.
  // Gate off or shadow: nothing named, no query.
  const catalogOk = await SERVICE_BOOKING_POLICY.isSelfBookingCatalogBookable(db, { serviceKey: args.serviceKey, catalogKeys: BOOKING_FUNNEL_SERVICE_CATALOG_KEYS });
  if (!catalogOk || !(await SERVICE_BOOKING_POLICY.removedServicesAreQuoted(db, args))) return { slots: [], days: [], nearby: false, total_feasible: 0 };
  const serviceLines = funnelServiceLines(args.serviceKey);
  const allowMakeRoom = !args.verifiedOnly && !args.noCustomerReads ? true : null;
  return buildBookingAvailability({ ...args, selfServeNotice: true, allowMakeRoom, capacityPlacement: bookInsertionOffersLive(), ...(serviceLines ? { serviceLines } : {}) });
}

// The customer a /book offer may be made to, or null. The ONE eligibility
// predicate the texting AI's offers share (availabilityForExistingCustomer here,
// services/scheduling/text-offer-times.js for the pin-based text callers):
//   - active: true — the bearer resolver's own rule (middleware/auth.js
//     resolveBearerCustomer): an inactive/cancelled customer cannot sign in to
//     /book, so the texting AI must not offer them times it could not commit;
//   - createSelfBooking's own rule: under bookingCustomersOnly a row still in a
//     pre-customer pipeline stage is not a verified customer and cannot book, so
//     it is offered nothing either.
// `internal` is for staff-side reads that only pick a date and never quote a
// customer (the estimate converter's first service day): the account is not
// signed in and its stage may not have moved yet, so only a deleted row is
// refused.
async function bookableOfferCustomer(customerId, { internal = false } = {}) {
  if (!customerId) return null;
  const query = db('customers').where(internal ? { id: customerId } : { id: customerId, active: true }).whereNull('deleted_at');
  const customer = await query
    .first('id', 'account_id', 'pipeline_stage', 'latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip');
  if (!customer) return null;
  if (!internal && require('../config/feature-gates').isEnabled('bookingCustomersOnly') && PRE_CUSTOMER_PIPELINE_STAGES.has(String(customer.pipeline_stage || ''))) return null;
  return customer;
}

// What the /book funnel would offer an EXISTING customer for one funnel
// service (GET /availability with no date range: the customer's own booking
// pin, the service's catalog duration, the default window) — null when there
// is nothing to commit against: /book off, no funnel service (createSelfBooking
// refuses an empty serviceKey), the customer gone, or no resolvable pin (no
// coordinates and no geocodable address, or a staff review holding it), or
// an inactive account.
async function availabilityForExistingCustomer({ customerId, serviceKey }) {
  const funnelKey = normalizeBookingServiceKey(serviceKey);
  if (!customerId || !funnelKey) return null;
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('selfBooking')) return null;
  const customer = await bookableOfferCustomer(customerId);
  const location = customer ? await customerBookingLocation(customer) : null;
  if (!location) return null;
  return availabilityForPin({ lat: location.lat, lng: location.lng, serviceKey: funnelKey });
}

// The /book funnel's default offer for one map pin and one funnel service: the
// service's catalog duration, the default window, a full block of hourly
// windows on an open route day. The one tail availabilityForExistingCustomer
// (a customer's own pin) and the text-side callers that hold only a pin
// (services/scheduling/text-offer-times.js, GATE_MULTI_TECH_TEXT_TIMES) share,
// so a text-offered time and the website's come from one finder. Null when
// /book is off, the service is no funnel service or the pin is missing.
// Six options only the hourly route check's slot-rule decision passes
// (day-replan/route-check.js, which only reads the offer); unset = as before:
//   `paidLookups: false` buys nothing: no road lookup (find-time
//     travelAllowance) and no forecast (the rain chips and the rain rank; both
//     only stamp or order the offers, never add or drop one);
//   `through` (YYYY-MM-DD) searches at least to that date, as /book's own
//     "Find more dates" request can, never past the 90-day horizon;
//   `crew` offers each date only from the technicians who work it (crewSlots),
//     and its customer route check keeps no floor (a floor over part of the
//     pool is not /book's; the decision asks /book's own pool for that);
//   `now` (a Date) is the clock the offer is built for (the offer window and
//     the notice window): the run's own; unset = the wall clock;
//   `surface` labels the ask for the customer route check (default 'book'):
//     the route check's asks log as 'route_check', apart from customer
//     searches, under the same rules (`verifiedOnly` then judges the days
//     after today only);
//   `verifiedOnly` takes no fallback list: an unreadable closed-day list
//     (blackout dates, weekly days off, holidays), service-line map or
//     territory, a failed occupancy read, or a customer route check that
//     failed, ran out of time, could not score a route or kept its whole week
//     (the floor), throws instead of serving the unchecked list the customer
//     keeps. Its check waits up to 15 seconds. Two cached reads keep their
//     last good value on a failed refresh (the customer window config, the
//     expected-minutes catalog). The zone route days change the offer only
//     under capacity routing, as the capacity finder's own reads do (the
//     decision marks that answer `travel: 'modeled'`).
async function availabilityForPin({ lat, lng, serviceKey, internal = false, paidLookups, through, crew, now, surface, verifiedOnly }) {
  const funnelKey = normalizeBookingServiceKey(serviceKey);
  // A SQL NULL / blank must not read as 0 (Number(null) is 0: the Gulf of Guinea).
  const pin = [lat, lng].map((v) => (v == null || String(v).trim() === '' ? NaN : Number(v)));
  if (!funnelKey || pin.some((v) => !Number.isFinite(v) || v === 0)) return null;
  // `internal`: a staff-side date pick (the estimate converter) never depends on
  // the PUBLIC funnel's kill switch; every customer-facing reader keeps it.
  if (!internal && !require('../config/feature-gates').isEnabled('selfBooking')) return null;
  const config = await loadBookingConfig();
  const today = now || new Date();
  const { minDate, maxDate, defaultTo } = bookingOfferWindow(config, today);
  const rangeTo = through && through > defaultTo ? [through, maxDate].sort()[0] : defaultTo;
  return buildFunnelAvailability({
    // Customer-facing text offers only; a staff-side pick (`internal`) is never filtered.
    ...(internal ? {} : { surface: surface || 'book' }),
    lat: pin[0], lng: pin[1], duration: resolveBookingDuration(null, config, funnelKey),
    rangeFrom: minDate, rangeTo, config, today, serviceKey: funnelKey,
    // The /book page's own first request always sends expand=open
    // (PublicBookingPage.jsx), so an open route day offers its full block of
    // hourly windows there — and here.
    expandOpenDays: true,
    // Same online-booking arrival grace as /availability + /find-slots (a
    // no-op while GATE_BOOK_ARRIVAL_GRACE is off): the texting AI offers
    // exactly what /book would show this customer, graced slots included.
    bookArrivalGrace: true,
    paidLookups,
    crew,
    verifiedOnly,
  });
}

function hasInvalidDateRange(dateFrom, dateTo) {
  if (dateFrom !== undefined && (typeof dateFrom !== 'string' || !validCalendarDate(dateFrom))) return true;
  if (dateTo !== undefined && (typeof dateTo !== 'string' || !validCalendarDate(dateTo))) return true;
  return false;
}

function requireSelfBookingEnabled(req, res, next) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('selfBooking')) {
    return res.status(503).json({ error: 'Self-scheduling coming soon' });
  }
  return next();
}

function validateAvailabilityDateRange(req, res, next) {
  const { date_from, date_to } = req.query;
  if (hasInvalidDateRange(date_from, date_to)) {
    return res.status(400).json({ error: 'date_from and date_to must be YYYY-MM-DD' });
  }
  return next();
}

const availabilityLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyGenerator: unauthenticatedAuthLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many availability checks — please try again later.' },
});

// GET /api/booking/availability
//   query: lat, lng, address, city, state, zip, unit, estimate_id,
//          service_type, duration_minutes, date_from, date_to
router.get('/availability', requireSelfBookingEnabled, availabilityLimiter, validateAvailabilityDateRange, async (req, res, next) => {
  try {
    const { isEnabled } = require('../config/feature-gates');

    const {
      lat, lng, address, city, state, zip, unit, estimate_id,
      service_type, duration_minutes,
      date_from, date_to,
    } = req.query;

    const config = (await db('booking_config').first()) || {
      advance_days_min: 0, advance_days_max: 14,
      slot_duration_minutes: 60,
      day_start: '08:00', day_end: '18:00',
      max_self_books_per_day: 3,
    };

    const customersOnly = isEnabled('bookingCustomersOnly');
    const { resolveBearerCustomer } = require('../middleware/auth');
    const authedCustomer = customersOnly ? await resolveBearerCustomer(req) : null;
    if (customersOnly && !authedCustomer && req.bearerTokenExpired) {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    const { lat: resolvedLat, lng: resolvedLng, disclosable: coordsDisclosable } = await resolveOfferCoords({
      lat, lng, address, city, state, zip, unit, estimate_id,
      authedCustomer,
    });
    if (!resolvedLat || !resolvedLng) {
      return res.status(400).json({ error: 'address, lat/lng, or city required' });
    }

    // A caller-supplied range is honored but clamped to the 90-day horizon so a
    // "Find more dates" / specific-date request can reach further out.
    const today = new Date();
    const { minDate, maxDate, defaultTo } = bookingOfferWindow(config, today);
    const clamp = (d, fallback) => {
      if (!d) return fallback;
      if (d < minDate) return minDate;
      if (d > maxDate) return maxDate;
      return d;
    };
    const rangeFrom = clamp(date_from, minDate);
    let rangeTo = clamp(date_to, defaultTo);
    if (rangeTo < rangeFrom) rangeTo = rangeFrom;

    // Server-derived duration: a recognized funnel service (the client sends
    // its catalog id as service_type) pins the duration from the server-side
    // catalog mirror; unknown labels keep the 45–90 clamp. The builder must
    // never shape — or SIGN — offers around a forged value.
    const serviceKey = normalizeBookingServiceKey(service_type);
    const duration = resolveBookingDuration(duration_minutes, config, serviceKey);

    const availability = await buildFunnelAvailability({
      // Offer list: the route check applies (GATE_CUSTOMER_ROUTE_CHECK). /confirm and the
      // capture-intent revalidation rebuild without a surface and see the unfiltered list.
      surface: 'book',
      lat: resolvedLat, lng: resolvedLng, duration, rangeFrom, rangeTo, config, today,
      // "expand=open" widens otherwise-empty days into full hourly windows — used
      // when the customer browses a specific date / "Find more dates".
      expandOpenDays: req.query.expand === 'open',
      serviceKey, estimateId: estimate_id,
      // Online-booking arrival grace (GATE_BOOK_ARRIVAL_GRACE; a no-op while
      // the gate is off): this offer's own commit is createSelfBooking, which
      // applies the matching waiver + grace bound.
      bookArrivalGrace: true,
    });

    const publicAvailability = stripMakeRoomFlag(availability);
    // Coords the caller didn't already hold (estimate_id → customer record,
    // zone center) are rounded on the way out — see resolveBookingCoords.
    res.json({
      slots: publicAvailability.slots,
      days: publicAvailability.days,
      nearby: availability.nearby,
      lat: coordsDisclosable ? resolvedLat : roundPublicCoord(resolvedLat),
      lng: coordsDisclosable ? resolvedLng : roundPublicCoord(resolvedLng),
      duration_minutes: duration,
      service_type: service_type || null,
      total_feasible: availability.total_feasible,
      // Proof-of-funnel token the client echoes to /capture-intent.
      capture_token: mintCaptureToken(captureIpKey(req)),
    });
  } catch (err) {
    logger.error('[booking:availability] failed:', err);
    next(err);
  }
});

// parseWhen below is a paid model call with no dedicated limiter — the
// general API limit (1,500/15min) left a wide-open per-IP AI spend budget.
// Generous for a real funnel session (a customer refines "when" a handful
// of times), tight against scripted floods. Mirrors captureIntentLimiter's
// two-layer style.
const findSlotsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many searches — please try again in a minute.' },
});
const findSlotsHourlyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many searches — please try again later.' },
});

// POST /api/booking/find-slots — Waves AI date/time search.
//   body: { query, lat, lng, address, city, state, zip, unit, estimate_id,
//           service_type, duration_minutes }
//   Parses the natural-language "when" into a date window + time-of-day, then
//   returns the matching open slots (same shape as /availability) plus a short
//   summary line and a `nearby` flag for the soft route-density message.
router.post('/find-slots', findSlotsLimiter, findSlotsHourlyLimiter, async (req, res, next) => {
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('selfBooking')) {
      return res.status(503).json({ error: 'Self-scheduling coming soon' });
    }

    const {
      query, lat, lng, address, city, state, zip, unit, estimate_id,
      service_type, duration_minutes,
    } = req.body || {};
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) return res.status(400).json({ error: 'query required' });
    if (cleanQuery.length > 500) return res.status(400).json({ error: 'query too long' });

    const config = (await db('booking_config').first()) || {
      advance_days_min: 0, advance_days_max: 14,
      slot_duration_minutes: 60,
      day_start: '08:00', day_end: '18:00',
      max_self_books_per_day: 3,
    };

    const customersOnly = isEnabled('bookingCustomersOnly');
    const { resolveBearerCustomer } = require('../middleware/auth');
    const authedCustomer = customersOnly ? await resolveBearerCustomer(req) : null;
    if (customersOnly && !authedCustomer && req.bearerTokenExpired) {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    const { lat: resolvedLat, lng: resolvedLng, disclosable: coordsDisclosable } = await resolveOfferCoords({
      lat, lng, address, city, state, zip, unit, estimate_id,
      authedCustomer,
    });
    if (!resolvedLat || !resolvedLng) {
      return res.status(400).json({ error: 'address, lat/lng, or city required' });
    }

    const today = new Date();
    const { parseWhen, summarizeWindow } = require('../services/scheduling/parse-when');
    const when = await parseWhen(cleanQuery, {
      now: today,
      minDaysOut: config.advance_days_min ?? 0,
      maxDaysOut: MAX_BOOKING_HORIZON_DAYS,
      defaultWindowDays: config.advance_days_max ?? 14,
    });

    // Same server-side derivation as /availability — signed offers must only
    // ever cover durations the funnel catalog genuinely emits.
    const serviceKey = normalizeBookingServiceKey(service_type);
    const duration = resolveBookingDuration(duration_minutes, config, serviceKey);

    const availability = await buildFunnelAvailability({
      surface: 'book',
      lat: resolvedLat, lng: resolvedLng, duration,
      rangeFrom: when.dateFrom, rangeTo: when.dateTo, config, today,
      timeOfDay: when.timeOfDay,
      expandOpenDays: true,
      serviceKey, estimateId: estimate_id,
      // Same online-booking arrival grace as /availability (see there).
      bookArrivalGrace: true,
    });

    const publicAvailability = stripMakeRoomFlag(availability);
    const slotCount = (availability.days || []).reduce((n, d) => n + (Array.isArray(d.slots) ? d.slots.length : 0), 0);
    res.json({
      summary: summarizeWindow(when, { count: slotCount, nearby: availability.nearby }),
      understood: when.understood,
      window: { date_from: when.dateFrom, date_to: when.dateTo },
      time_of_day: when.timeOfDay,
      nearby: availability.nearby,
      slots: publicAvailability.slots,
      days: publicAvailability.days,
      // Same coordinate-echo rule as /availability (see resolveBookingCoords).
      lat: coordsDisclosable ? resolvedLat : roundPublicCoord(resolvedLat),
      lng: coordsDisclosable ? resolvedLng : roundPublicCoord(resolvedLng),
      duration_minutes: duration,
      service_type: service_type || null,
      capture_token: mintCaptureToken(captureIpKey(req)),
    });
  } catch (err) {
    logger.error('[booking:find-slots] failed:', err);
    next(err);
  }
});

// POST /api/booking/confirm
// The pin a seeded follow-up's conflict sweep measures with: the row's own
// stamped lat/lng when the seeder copied one from the parent, else the
// booking pin the parent commit used. A SQL NULL must fall through — /book
// parents are inserted without a stamp, and Number(null) is 0, which would
// measure every follow-up from the Gulf of Guinea (GH codex #3803 r2 P1).
function seededRowPin(row, offerLat, offerLng) {
  const own = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  const fallback = (v) => (Number.isFinite(v) ? v : null);
  return {
    lat: own(row?.lat) ?? fallback(offerLat),
    lng: own(row?.lng) ?? fallback(offerLng),
  };
}

function storedBookingPin(customer) {
  const pair = [customer?.latitude, customer?.longitude];
  if (pair.some(value => value == null || String(value).trim() === '' || !Number.isFinite(Number(value)) || Number(value) === 0)) return null;
  return { lat: Number(pair[0]), lng: Number(pair[1]) };
}

function bookingAddressStamp(customer) {
  return Object.fromEntries(['line1', 'line2', 'city', 'state', 'zip'].map(part => [
    `service_address_${part}`,
    customer?.[part.startsWith('line') ? `address_${part}` : part] || null,
  ]));
}

// Load a missing primary pin from the server-owned address before taking
// scheduling locks. The public echo proves the signed grid, not an exact
// customer pin, so it must never be persisted as our geocoding authority.
async function preloadBookingLocation(customer) {
  if (!customer || storedBookingPin(customer)) return null;
  const review = await require('../services/customer-geocode-review').reviewedServiceLocation({
    customer_id: customer.id, ...bookingAddressStamp(customer),
  });
  if (review) return review.location;
  return require('../services/scheduling/day-stops').resolveServiceLocation({
    ...customer, lat: null, lng: null,
  });
}

// The pin a booking for this existing customer commits at: its stored pin,
// else preloadBookingLocation's staff-verified pin or canonical geocode of
// the server-owned address — null while a staff review holds it, or when
// nothing resolves. The offer paths build on it too (resolveOfferCoords,
// reservice-public's buildAvailabilityForCustomer), so an offer is made at
// the location its confirmation re-derives (Codex #4992 P1).
async function customerBookingLocation(customer) {
  const location = storedBookingPin(customer) || await preloadBookingLocation(customer);
  return storedBookingPin({ latitude: location?.lat, longitude: location?.lng });
}

// The placement source for a self-booked visit's route number:
// /book itself is 'self_booking'; the internal callers pass callbackVisit: the
// re-service page ('reservice'), the commercial first-visit page
// ('commercial_first_visit', isCallback false with an estimateGuard) and the
// inspection page ('inspection', isCallback false).
function bookingPlacementSource(callbackVisit) {
  if (!callbackVisit) return 'self_booking';
  if (callbackVisit.isCallback !== false) return 'reservice';
  return callbackVisit.estimateGuard ? 'commercial_first_visit' : 'inspection';
}

const slotJustTaken = () => Object.assign(new Error('That time slot was just taken. Please pick another.'), {
  statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
});

// createSelfBooking — the booking-commit operation behind POST /api/booking/confirm,
// extracted so non-HTTP callers (e.g. the voice agent's confirm_booking tool) run the
// EXACT same path: customer resolution, advisory-locked conflict re-check, the two-row
// transaction, and post-commit seeding/reminders/SMS/lead-conversion. Does NOT check
// the selfBooking gate (the caller decides). Returns a discriminated result
// { ok:true, body } | { ok:false, status, error }; throws on unexpected errors.
// County records could not confirm the house number the quote was priced
// at (public-quote address_unverified): the office confirms the address on
// the callback before anything is scheduled. Same shape as the other
// createSelfBooking refusals (the route maps status + error to the reply).
// `lead` is an untrusted correlation value: a malformed one is ignored
// (never cast into a UUID column — 22P02 would 500 an otherwise valid
// booking; codex r9 P2).
const LEAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADDRESS_UNVERIFIED_REFUSAL = () => ({
  ok: false,
  status: 409,
  code: 'ADDRESS_UNVERIFIED',
  error: 'County records could not confirm this house number. Our office will verify the address with you before scheduling.',
});

// Every self-booked visit anchors to the customer's saved property when it has
// exactly one active property (never guessed on multi-property accounts, and
// never overriding a stamp that already carries a property or its own street).
// Without this the visit lands with a blank property_id and stays invisible to
// property-keyed routing/hygiene until a human links it.
async function selfBookingPropertyId(trx, { customerId, sourceEstimateId, stamp }) {
  if (!(await trx.schema.hasColumn('scheduled_services', 'property_id'))) return null;
  const target = { customer_id: customerId, source_estimate_id: sourceEstimateId || null, ...(stamp || {}) };
  const cols = { property_id: true, source_estimate_id: true, service_address_line1: true };
  await require('../services/customer-properties').anchorSoleProperty(target, cols, trx);
  return target.property_id || null;
}

function verifiedWeatherServiceTypes({ callbackVisit, serviceKey }) {
  if (callbackVisit) {
    return [{
      name: callbackVisit.serviceType || callbackVisit.serviceKey || '',
      serviceKey: callbackVisit.serviceKey || null,
    }];
  }
  const keys = String(serviceKey || '').split('+').map((k) => k.trim()).filter(Boolean);
  // Funnel keys (e.g. 'termite') are not catalog service_keys; leave serviceKey null
  // so isOutdoorSelfBookingResolved resolves each trusted canonical label via withCatalogKeys,
  // matching buildBookingAvailability's offer-time classification.
  return keys.map((k) => ({
    name: BOOKING_FUNNEL_SERVICE_LABELS[k] || k.replace(/_/g, ' '),
    serviceKey: null,
  }));
}

async function assertNotSelfBookingOutdoorHeld({ slotDateStr, slotStart, slotEnd, durationMinutes, technicianId, callbackVisit, serviceKey, conn }) {
  const { isCommitBlockedByOutdoorHold } = require('../services/scheduling/rain-outdoor-hold');
  const blocked = await isCommitBlockedByOutdoorHold({
    date: slotDateStr,
    startHHMM: slotStart,
    endHHMM: slotEnd,
    durationMinutes,
    technicianId,
    serviceTypes: verifiedWeatherServiceTypes({ callbackVisit, serviceKey }),
    conn,
  });
  if (blocked) {
    throw Object.assign(new Error('Those morning hours are paused for rain — please pick another time.'), {
      statusCode: 409,
      isOperational: true,
      code: 'SLOT_UNAVAILABLE',
    });
  }
}

const SELF_BOOKING_RETRYABLE_TX_CODES = new Set(['SLOT_TAKEN', 'ALREADY_BOOKED', 'SLOT_UNAVAILABLE', 'SELF_SERVE_NOTICE', 'LOCATION_CHANGED_RETRY', 'CUSTOMER_CHANGED_RETRY', 'ADDRESS_UNVERIFIED', 'ESTABLISHED_CUSTOMER_SIGN_IN', 'ESTIMATE_CHANGED', 'COMMIT_GUARD_REFUSED']);
const isSelfBookingRetryableTxError = (code) => SELF_BOOKING_RETRYABLE_TX_CODES.has(code) || SERVICE_BOOKING_POLICY.POLICY_REFUSAL_CODES.has(code);

async function createSelfBooking(payload = {}) {
    const {
      estimate_id, estimate_share_token, pricing_estimate_id, estimate_token, customer_id, lead_id,
      slot_date, slot_start, slot_end,
      slot_sig,
      technician_id,
      service_type,
      service_id,
      quoted_service_label,
      duration_minutes,
      source_estimate_id,
      recurring_pattern,
      customer_notes,
      source,
      referrer_url,
      attribution,
      new_customer,
      accept_token,
      payAtVisit,
      customersOnly,
      authedCustomer,
      callbackVisit,
      commitGuard,
    } = payload;

    // callbackVisit is INTERNAL-ONLY (reservice-public.js, inspection-public.js):
    // a server-resolved { serviceKey, serviceId, serviceType, durationMinutes,
    // isCallback?, dedupeLane?, expectedIdentity?, expectedLocation?, alertLabel? } describing a free internal-
    // caller booking. It swaps the funnel catalog resolution for the caller's
    // catalog row and skips the funnel-only follow-ons (signed-offer gate,
    // card-capture step, ad attribution, customer promotion, quarterly
    // follow-up seeding). isCallback (default true) additionally marks the
    // visit is_callback so completion never bills it and callback reporting
    // counts it — false for a non-re-service internal booking (an assessment
    // is free without being a warranty callback). dedupeLane (default true)
    // additionally takes the reservice-lane advisory lock and re-checks the
    // RESERVICE_LANES-keyed open-callback dedupe — false for a caller whose
    // serviceKey isn't a re-service lane (that check's fallback classification
    // would false-hit on an unrelated open pest/lawn re-service); such a
    // caller owns its own pre-commit idempotency check. alertLabel is the
    // internal SMS line for a non-re-service caller; a re-service (no
    // alertLabel) sends no internal SMS — reservice-public.js rings its own
    // reservice_self_booked bell. Like
    // authedCustomer/payAtVisit, callbackVisit must be set AFTER the body
    // spread at every public call site (/confirm nulls it) — a crafted body
    // must never mint itself a free callback or skip the offer sig.
    //
    // callbackVisit.billing ({ estimatedPrice }, commercial-first-visit.js
    // only): a PAID internal booking, never a
    // callback — the visit carries the server-resolved per-visit price and
    // invoices on completion. callbackVisit.estimateGuard ({ estimateId,
    // revalidate(trx) }): a booking made from an estimate's page
    // (commercial-first-visit.js, estimate-assessment-public.js) re-checks
    // that estimate inside the booking transaction (see the lock below).
    // callbackVisit.slotGuard(trx, { zone }) (the lead assessment link): the
    // caller's own re-check of this slot on the booking transaction, under the
    // date lock, given the zone this booking stamps on its visit; false
    // refuses it as a taken slot. callbackVisit.zoneAddress(customer) (the lead
    // assessment link): given this booking's own customer row, the booking
    // address the caller's list resolved its zone from ({ address, city }, or
    // null): a typed address, or that row's own address when the booking uses
    // the profile's; this booking's zone is that address's zone, resolved the
    // same way, else the zone of this booking's customer's city on file
    // (slot-zone.js leadBookingZone), so the list, the slot guard and the
    // stamp agree.
    const paidInternalVisit = callbackVisit && callbackVisit.isCallback === false
      && Number.isFinite(Number(callbackVisit.billing?.estimatedPrice)) && Number(callbackVisit.billing.estimatedPrice) > 0
      ? { estimatedPrice: Math.round(Number(callbackVisit.billing.estimatedPrice) * 100) / 100 }
      : null;

    if (!slot_date || !slot_start) {
      return { ok: false, status: 400, error: 'slot_date and slot_start required' };
    }

    // Normalize the calendar day ONCE and use it for the advisory locks,
    // the idempotency lookup, conflict checks, and inserts — an
    // equivalent-but-differently-shaped date string would otherwise take
    // a different lock key and bypass serialization entirely.
    const slotDateStr = String(slot_date).split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(slotDateStr)) {
      return { ok: false, status: 400, error: 'Invalid slot_date' };
    }
    // Reject malformed times up front: timeToMin() on garbage yields NaN,
    // which would sail through every numeric comparison below.
    if (!/^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(String(slot_start))) {
      return { ok: false, status: 400, error: 'Invalid slot_start' };
    }
    const todayEtStr = etDateString();
    if (slotDateStr < todayEtStr) {
      return { ok: false, status: 400, error: 'That date has already passed — please pick another day.' };
    }

    // Redemption re-check for owner blackout days: a signed slot offered
    // minutes before the admin blacked the date out must not stay bookable.
    // 409 + the standard refresh flow (the refreshed list drops the date).
    {
      const { isBlackoutDate } = require('../services/scheduling/blackout-dates');
      if (await isBlackoutDate(slotDateStr)) {
        return { ok: false, status: 409, error: 'That day is no longer available — please pick another day.' };
      }
    }

    // A new_customer payload whose street line carries a DIFFERENT inline
    // unit than the dedicated field points at two doors at once — fail closed
    // like the matching paths, instead of minting (or backfilling from) a
    // self-contradictory address. submittedInlineUnit also finds a unit
    // hiding mid-line in a full one-line address ("… Apt A Sarasota FL 34236").
    if (new_customer && unitsConflict(submittedInlineUnit(new_customer.address_line1), submittedDedicatedUnit(new_customer))) {
      return { ok: false, status: 400, error: 'The street address and unit number disagree — please re-enter your address.' };
    }

    // Resolve customer
    let custId = null;
    let estimate = null;
    // "Current customer" is narrower than "row in customers" (Codex round-3
    // P2): the public quote wizard upserts brand-new prospects as ACTIVE
    // customers rows (pipeline_stage 'new_lead', public-quote.js), and the
    // portal OTP verifies any active phone match — so a stranger could quote
    // themselves into the table and walk through the gate. Rows still in a
    // pre-customer pipeline stage are NOT verified customers here; they fall
    // through to the standing refusal (whose quote-wizard CTA is exactly
    // their path: finish the quote, accept, book via the accept link).
    // Unknown/legacy/null stages fail OPEN — a real customer with an unset
    // stage must never be locked out of booking. Won/active and even
    // churned/dormant rows pass: a lapsed customer self-booking a visit is
    // winback, not a stranger.
    const verifiedCurrentCustomer = (authedCustomer
      && !(customersOnly && PRE_CUSTOMER_PIPELINE_STAGES.has(String(authedCustomer.pipeline_stage || ''))))
      ? authedCustomer : null;
    // A known-customer identity (portal bearer, or an estimate bound by a
    // server-issued token below) proves the ACCOUNT, not the typed address —
    // and the committed booking dispatches to the bound customer row's
    // address while capacity/slot-sig were checked against the SUBMITTED one
    // (Codex P1/P2, rounds 1 + 5). So when an address was submitted, bind
    // the booking to whichever of the account's property rows it matches
    // (same addressMatchesCustomer rule as the customer_id path below); no
    // match → refuse with a fix-it path instead of silently dispatching to
    // the wrong door. No submitted address → the row's own address is the
    // booking address, bind directly.
    const bindCustomerRowByAddress = async (row) => {
      const matched = await findAccountPropertyByAddress(row, {
        address: new_customer?.address_line1,
        zip: new_customer?.zip,
        unit: new_customer?.address_line2,
      });
      if (!matched) {
        return {
          error: {
            ok: false,
            status: 400,
            error: "That address doesn't match what we have on file for your account. Double-check the street address, or call (941) 297-5749 and we'll get it updated.",
          },
        };
      }
      return { custId: matched.id };
    };
    // Verified portal bearer wins identity outright (customers-only gate):
    // the row came from a JWT the route resolved server-side, so client-sent
    // customer_id / phone-match / estimate identity paths below are all
    // skipped via their existing `!custId` guards — a crafted body can't
    // re-point a verified customer's booking at someone else.
    if (verifiedCurrentCustomer) {
      const bound = await bindCustomerRowByAddress(verifiedCurrentCustomer);
      if (bound.error) return bound.error;
      custId = bound.custId;
    }
    // Only TOKEN-PROVEN paths (verified estimate, or a wizard estimate whose
    // share token the caller possesses) may write a submitted unit onto an
    // existing record. Phone-on-file and the public address lookup are
    // knowledge, not possession — anyone who knows the phone or address could
    // otherwise attach an arbitrary unit to the customer.
    let unitBackfillAllowed = false;
    if (estimate_id) {
      estimate = await db('estimates').where('id', estimate_id).first();
      // Do NOT resolve identity from an unverified quote-wizard / handoff draft
      // (linked to a customer by unverified phone/email) — trusting it would let
      // anyone who quotes with a victim's contact then POST estimate_id here to
      // book under that customer. Only verified estimates (admin/accepted,
      // source !== 'quote_wizard') resolve identity; quote handoffs are used for
      // PRICING only, via pricing_estimate_id.
      //
      // Under the customers-only gate, a RAW verified-estimate id is no longer
      // enough (Codex round-5 P1): estimate UUIDs ride URLs/SMS/logs beside
      // their HMACs, so id-without-token would let anyone who saw a link (or
      // stripped its token) book as that estimate's customer, skipping the
      // gate entirely. Gate on → this branch also demands the SHARE token —
      // the legacy /book/:estimateToken page posts it — putting it on the
      // same possession footing as the wizard branch below. Gate off →
      // unchanged.
      if (!custId && estimate && estimate.source !== 'quote_wizard'
          && (!customersOnly
            || (estimate.token && estimate_share_token
              && String(estimate.token) === String(estimate_share_token)))) {
        custId = estimate.customer_id;
        unitBackfillAllowed = true;
      }
      // A quote-wizard estimate still resolves identity when the caller proves
      // possession of its SHARE token (the legacy /book/:estimateToken page
      // posts the token it loaded the estimate with). Share tokens are
      // staff/system-issued to the estimate's own contact and are NEVER exposed
      // by the public quote flow — unlike the raw id, which /public/quote/calculate
      // returns to whoever ran the quote — so this keeps the legacy linked-booking
      // path working for promoted wizard estimates without re-opening the
      // forged-estimate_id identity hole.
      if (!custId && estimate && estimate.source === 'quote_wizard'
          && estimate.token && estimate_share_token
          && String(estimate.token) === String(estimate_share_token)) {
        custId = estimate.customer_id;
        unitBackfillAllowed = true;
      }
    }
    // NB: ?lead=<lead_id> is NOT trusted for identity. A lead_id is mintable
    // from a known phone/email via the public quote flow, so using it to resolve
    // the customer would bypass the phone-on-file guard. It is used only as a
    // "this booking came from an estimate deep link" signal for the
    // customer-derived lead conversion after the booking commits (see below).
    // …and, fail-closed, as the carrier of the quote's county-roll address
    // verdict (public-quote address_unverified): a bare /book link minted
    // by a run with no draft has no handoff token for the draft predicate
    // to refuse, so the flag is enforced here — against the ADDRESS being
    // booked, never as identity (a forged lead id can only block a booking
    // at a premise the roll could not match, never enable one). Only when
    // the submitted address is the flagged premise (codex #4667 r6 P1).
    // The lead-named verdict is judged ONLY inside the booking transaction
    // below, where it can be reconciled with newer clean verdicts for the
    // contact pair under the shared advisory lock (codex r11 P2).
    // The same verdict on a TOKEN-VERIFIED pricing handoff, checked
    // unconditionally — before any booking write and regardless of the
    // customers-only gate or an authenticated customer: the draft
    // predicate's refusal only ever ran inside the gate branch, so an
    // earlier valid handoff could still create a single appointment at the
    // flagged address (pre-push audit P1 on #4667).
    if (pricing_estimate_id && estimate_token) {
      try {
        const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
        if (verifyEstimateHandoffToken(pricing_estimate_id, estimate_token)) {
          const handoffDraft = await db('estimates').where({ id: pricing_estimate_id }).first('estimate_data');
          const data = typeof handoffDraft?.estimate_data === 'string'
            ? (() => { try { return JSON.parse(handoffDraft.estimate_data); } catch { return null; } })()
            : handoffDraft?.estimate_data;
          if (data?.addressUnverified === true) return ADDRESS_UNVERIFIED_REFUSAL();
        }
      } catch (handoffErr) {
        logger.warn(`[booking] handoff address-verdict check failed: ${handoffErr.code || handoffErr.name || 'error'}`);
      }
    }

    // Customers-only gate (GATE_BOOKING_CUSTOMERS_ONLY, owner directive
    // 2026-07-23): with no verified customer (portal bearer) and no
    // estimate-bound identity, refuse BEFORE the typed-phone match and the
    // new-customer mint below. Placement matters twice over: it stops
    // strangers creating customer records, and it stops "I typed a phone
    // number I know" from impersonating an existing customer without OTP.
    // Estimate entries stay allowed two ways: identity resolved from a
    // verified/share-token estimate above (custId set), or a valid HMAC
    // pricing handoff (the one-time estimate-accept booking link, which
    // legitimately creates the customer it prices for). The refusal carries
    // the quote-wizard URL so the client renders a forward action, never a
    // dead end.
    let contactLinkedHandoff = null;
    if (customersOnly && !custId) {
      const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
      // Two token-proven entries can pass: the quote-wizard pricing handoff
      // (pricing_estimate_id + its HMAC — quote-first booking is the
      // sanctioned funnel for new customers) and the accepted-estimate /
      // admin-resend booking link (source_estimate_id + the namespaced
      // accept HMAC). The namespace keeps the two token kinds from
      // substituting for each other.
      //
      // But possession alone is NOT identity (Codex rounds 4-5: links
      // forward, and anyone can mint a pricing handoff by running the
      // public quote wizard). BOTH passes are therefore BOUND to the
      // estimate the token names, never generic:
      //   - the estimate's customer books AS that customer, through the
      //     same address-to-account-property bind as the bearer path
      //     (custId set here → the legacy typed-phone / customer_id paths
      //     below are all skipped, so a self-minted handoff can no longer
      //     re-point a booking at an unrelated on-file customer);
      //   - a customer-less estimate books only if the typed phone matches
      //     the estimate's own contact phone (its new-customer mint);
      //   - a missing estimate, a vanished customer row, an address that
      //     matches no account property, or a foreign contact all fall to
      //     the refusal / fix-it responses below.
      const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
      // contactLinked = the estimate is a public quote-wizard draft, whose
      // customer_id was attached by matching the UNVERIFIED contact the
      // anonymous quoter typed (public-quote findExistingCustomerByContact),
      // and whose handoff token is returned to that same anonymous caller.
      // Possession of that token proves the quoter reached the draft, NOT
      // that they are the matched customer — so a draft linked to an
      // ESTABLISHED customer must not act as that customer's identity (anyone
      // knowing a customer's phone + street could otherwise book AS them,
      // bypassing this gate's whole purpose). The binding is tagged here and
      // the refusal is enforced later, inside the booking transaction under
      // the customer lock (assertContactLinkedHandoffProvisional): after the
      // address bind and signed-slot validation, so the 409 is never an
      // early oracle for "is this contact a customer", and against the
      // customer's CURRENT stage rather than a stale gate-time read. A draft
      // linked to a row still in a pre-customer stage is the quoter's OWN
      // freshly minted lead (public-quote upserts new prospects as new_lead),
      // which this gate never protected — it keeps binding as before.
      // Staff/system issued links (the accept token) are NOT contact-linked:
      // their token goes to the estimate's own contact, so they stay identity.
      const bindGateEstimate = async (estimateId, { contactLinked = false } = {}) => {
        const gateEstimate = await db('estimates')
          .where('id', estimateId)
          .first()
          .catch(() => null);
        if (!gateEstimate) return { valid: false };
        if (gateEstimate.customer_id) {
          const estCustomer = await db('customers')
            .where('id', gateEstimate.customer_id)
            .whereNull('deleted_at')
            .first()
            .catch(() => null);
          if (!estCustomer) return { valid: false };
          const bound = await bindCustomerRowByAddress(estCustomer);
          if (bound.error) return { valid: true, error: bound.error };
          // contactLinkedRootId marks the binding as contact-derived: the
          // established-customer refusal is applied INSIDE the booking
          // transaction (assertContactLinkedHandoffProvisional), after the
          // address bind and signed-slot validation above, under the
          // customer row lock — never here.
          return { valid: true, custId: bound.custId, contactLinkedRootId: contactLinked ? estCustomer.id : null };
        }
        if (gateEstimate.customer_phone) {
          const typed = last10(new_customer?.phone);
          if (typed.length === 10 && typed === last10(gateEstimate.customer_phone)) {
            return { valid: true, custId: null }; // the estimate's own contact, minting their record
          }
        }
        return { valid: false };
      };
      let gatePass = { valid: false };
      if (pricing_estimate_id && verifyEstimateHandoffToken(pricing_estimate_id, estimate_token)) {
        // A valid HMAC proves the token was minted for THIS estimate id — but
        // the wizard refreshes drafts in place, so the estimate's CURRENT
        // shape may no longer be self-bookable (recalculated into commercial /
        // manual / mixed-billing / bed-bug, or promoted by staff). Re-check
        // the live row before honoring the token as a gate pass (Codex #2964
        // r2) — a stale link falls to the standing refusal, whose quote CTA
        // re-runs the wizard and mints a fresh, current link. The accept-token
        // arm below is deliberately NOT shape-checked: accepted estimates are
        // past 'draft' by definition and their booking link is the sanctioned
        // post-accept path.
        const { wizardDraftSelfServeBookable } = require('../services/booking-pay-at-visit');
        const handoffRow = await db('estimates').where('id', pricing_estimate_id).first().catch(() => null);
        let gateShapeOk = wizardDraftSelfServeBookable(handoffRow);
        if (!gateShapeOk && handoffRow?.archived_at
            && wizardDraftSelfServeBookable({ ...handoffRow, archived_at: null })) {
          // Consumed-by-booking replay: the first self-booking retired the
          // draft, so an IDENTICAL signed retry (committed but response
          // lost) must still reach createSelfBooking's replay path instead
          // of 403ing at the gate. Bound to the ORIGINAL booking tuple —
          // the consuming booking's own date + start (the same tuple the
          // downstream replay matches) — so a consumed link submitted for
          // a DIFFERENT slot is refused here rather than creating a second
          // appointment (there is no generic lane dedupe for ordinary
          // bookings). A staff-archived draft (no consuming booking) stays
          // dead, and the fee stamp re-checks the un-relaxed predicate
          // under its row lock either way.
          const consumedBy = await db('scheduled_services as ss')
            .join('self_booked_appointments as sba', 'sba.id', 'ss.self_booking_id')
            .where('ss.source_estimate_id', handoffRow.id)
            .where('sba.date', slot_date)
            .where('sba.start_time', slot_start)
            .whereNot('sba.status', 'cancelled')
            .first('ss.id')
            .catch(() => null);
          gateShapeOk = !!consumedBy;
        }
        if (gateShapeOk) {
          gatePass = await bindGateEstimate(pricing_estimate_id, { contactLinked: true });
          // A customer-less consumed draft deliberately yields NO custId
          // here: bindGateEstimate validates only the draft's stored
          // contact, and a forwarded handoff plus that stale contact must
          // not replay someone else's booking. The shared gate-independent
          // recovery below assigns the identity — bound to the CURRENT
          // consuming customer's contact (Codex #3500).
        }
      }
      if (!gatePass.valid && source_estimate_id && accept_token
          && verifyEstimateHandoffToken(`estimate-accept:${source_estimate_id}`, accept_token)) {
        gatePass = await bindGateEstimate(source_estimate_id);
      }
      if (gatePass.valid && gatePass.error) return gatePass.error;
      if (gatePass.valid && gatePass.custId) custId = gatePass.custId;
      if (gatePass.valid && gatePass.custId && gatePass.contactLinkedRootId) {
        contactLinkedHandoff = { rootId: gatePass.contactLinkedRootId, boundId: gatePass.custId };
      }
      if (!gatePass.valid) {
        const { ESTIMATE_MARKETING_REDIRECTS } = require('../config/estimate-marketing-redirects');
        return {
          ok: false,
          status: 403,
          customersOnly: true,
          quoteUrl: ESTIMATE_MARKETING_REDIRECTS['/quote'],
          error: "Online self-scheduling is for current Waves customers. New to Waves? Get your free quote and we'll take care of the rest.",
        };
      }
    }

    const rawSubmittedPhone = new_customer?.phone ? String(new_customer.phone).trim() : '';
    const phoneDigits = rawSubmittedPhone ? rawSubmittedPhone.replace(/\D/g, '') : '';
    if (rawSubmittedPhone && !normalizeUsPhoneLast10(rawSubmittedPhone)) {
      return { ok: false, status: 400, error: 'Please enter a valid 10-digit US phone number.' };
    }
    // Customer-less draft replay recovery — GATE-INDEPENDENT (Codex #3500):
    // when the quote's customer mirror failed, the first signed booking
    // created the customer and consumed the draft; an identical retry must
    // resolve that customer BEFORE the phone-on-file check 409s it away
    // from the idempotent replay. Token + exact slot tuple prove identity
    // (same binding as the customers-only gate exception).
    if (!custId && pricing_estimate_id) {
      try {
        const { verifyEstimateHandoffToken: verifyReplayToken } = require('../utils/estimate-handoff-token');
        if (verifyReplayToken(pricing_estimate_id, estimate_token)) {
          const consumed = await db('scheduled_services as ss')
            .join('self_booked_appointments as sba', 'sba.id', 'ss.self_booking_id')
            .where('ss.source_estimate_id', pricing_estimate_id)
            .where('sba.date', slot_date)
            .where('sba.start_time', slot_start)
            .whereNot('sba.status', 'cancelled')
            .first('ss.customer_id');
          if (consumed?.customer_id) {
            // Contact binding (Codex #3500 r4): the token proves the LINK,
            // not the caller — a forwarded/stale handoff plus a guessed
            // slot tuple must not resolve someone else's identity and pull
            // their confirmation/notes/card URL through the replay. The
            // SUBMITTED contact must match the consuming booking's
            // customer (exact validated NANP digits / email) before the
            // replay identity is assigned.
            const consumedCust = await db('customers')
              .where({ id: consumed.customer_id })
              .first('phone', 'email');
            if (consumedHandoffContactMatches(new_customer, consumedCust)) custId = consumed.customer_id;
          }
        }
      } catch (err) {
        logger.warn(`[booking:confirm] consumed-handoff customer recovery failed (continuing): ${err.message}`);
      }
    }
    if (!custId && rawSubmittedPhone) {
      const phoneMatch = await resolveSelfBookingPhoneOwner(rawSubmittedPhone, customer_id);
      if (phoneMatch.error) return phoneMatch.error;
      if (phoneMatch.custId) custId = phoneMatch.custId;
    }

    if (customer_id && !custId && !phoneDigits && !estimate_id) {
      const addressVerifiedCustomer = await db('customers')
        .where('id', customer_id)
        .whereNull('deleted_at')
        .andWhere(function () {
          this.whereNull('active').orWhere('active', true);
        })
        .first();
      if (
        !addressVerifiedCustomer
        || !new_customer
        || !addressMatchesCustomer(addressVerifiedCustomer, new_customer.address_line1, new_customer.zip, new_customer.address_line2)
      ) {
        return { ok: false, status: 400, error: 'Address verification required for existing customer booking' };
      }
      custId = addressVerifiedCustomer.id;
    }

    // Same condition the creation block below uses — resolved up front so the
    // identity failure keeps its early return while every validation that
    // needs no customer row runs BEFORE the insert.
    const willCreateCustomer = !!(!custId && new_customer && phoneDigits && new_customer.first_name);
    if (!custId && !willCreateCustomer) {
      return { ok: false, status: 400, error: 'customer_id, estimate_id, or new_customer required' };
    }

    const config = await loadBookingConfig();

    // Commit-time mirror of the builder's ET date bounds (advance_days_min
    // floor, 90-day browse horizon): the past-date checks above only reject
    // yesterday-and-earlier, so without this a direct POST could book a
    // same-day or far-future date the builder never offers.
    const slotDateError = validateBookingSlotDate(slotDateStr, config);
    if (slotDateError) {
      return { ok: false, status: 400, error: slotDateError };
    }

    // Duration is derived server-side — a recognized funnel service pins it
    // from the server-side catalog mirror (the raw minutes are ignored), and
    // unknown labels keep the 45–90 clamp — never trusted raw from the
    // payload, where a tiny forged value would shrink the overlap-check
    // window. The key preference (service_id → service_type → quoted label)
    // matches what the funnel actually posts: the catalog id rides
    // service_id; service_type carries the display label.
    // A callback visit's key/duration are server-resolved by the internal
    // caller from the re-service catalog row — the funnel normalize map
    // deliberately does NOT know the re-service keys (they stay
    // booking_enabled:false for the public funnel), so a public /confirm
    // can't reach them: without callbackVisit these keys normalize to ''
    // and fail the signed-offer gate below.
    const serviceKey = callbackVisit
      ? String(callbackVisit.serviceKey || '')
      : (normalizeBookingServiceKey(service_id)
        || normalizeBookingServiceKey(service_type)
        || normalizeBookingServiceKey(quoted_service_label));
    const duration = callbackVisit
      ? resolveCallbackDuration(callbackVisit.durationMinutes, config)
      : resolveBookingDuration(duration_minutes, config, serviceKey);

    // End time is ALWAYS start + server-resolved duration. A provided
    // slot_end must agree — a forged early end would slide under the
    // advisory-locked conflict check below.
    const endMin = timeToMin(slot_start) + duration;
    if (slot_end && timeToMin(slot_end) !== endMin) {
      return { ok: false, status: 400, error: 'slot_end doesn\'t match the requested slot — please pick your time again.' };
    }
    const endTime = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;

    // Commit-time re-check of the availability builder's slot rules (grid
    // alignment, working hours): the builder only OFFERS
    // conforming slots, but this endpoint is public, so a crafted payload
    // must not be able to book a slot the builder would never have offered.
    const geometryError = validateBookingSlotGeometry({
      startMin: timeToMin(slot_start), duration, config,
    });
    if (geometryError) {
      return { ok: false, status: 400, error: geometryError };
    }

    // Signed-offer proof (booking-audit rounds 2+3): the date/geometry/duration
    // mirrors above are defense-in-depth, but they can't prove this exact
    // (service, location, date, start, technician, duration) tuple was ever
    // OFFERED — a crafted /confirm could still book any in-range
    // weekday/weekend with an optional tech, or redeem an offer fetched for a
    // DIFFERENT address/service. Require the HMAC the availability builder
    // attached to the slot (mintSlotOfferField in buildBookingAvailability;
    // ~45-min expiry). Missing / expired / tampered / cross-context → the same
    // "pick another" 409 the funnel already recovers from (stepping back
    // re-fetches availability) — which is also the one-time cost for a
    // customer holding a pre-deploy slot list.
    //
    // Location scope: the booking's OWN coordinates, on the same rounding
    // grid the builder signed. Preference order mirrors what actually drives
    // the visit — the submitted new_customer coords (the funnel echoes the
    // availability response's resolved coords here, and they're what a
    // created customer record stores), else the resolved customer record's
    // coords. No coords at all → '' → can only verify an offer minted for ''
    // (which redeemable builders never mint).
    let offerLat = Number(new_customer?.lat);
    let offerLng = Number(new_customer?.lng);
    if ((!Number.isFinite(offerLat) || !Number.isFinite(offerLng)) && custId) {
      const coordRow = await db('customers').where('id', custId).first('latitude', 'longitude');
      offerLat = coordRow?.latitude != null ? parseFloat(coordRow.latitude) : NaN;
      offerLng = coordRow?.longitude != null ? parseFloat(coordRow.longitude) : NaN;
    }
    const offerLocationKey = bookingOfferLocationKey(
      Number.isFinite(offerLat) ? offerLat : null,
      Number.isFinite(offerLng) ? offerLng : null,
    );
    // The signed coordinates above prove what the availability builder
    // offered. Dispatch normally inherits the customer's live pin; a missing
    // pin needs a server-resolved visit stamp instead. Reload and fence that
    // effective location before any conflict/capacity simulation so those
    // checks model the same exact point as the inserted visit.
    let bookingLat = Number.isFinite(offerLat) ? offerLat : null;
    let bookingLng = Number.isFinite(offerLng) ? offerLng : null;
    let bookingLocationStamp = null;
    // An empty serviceKey can never have been offered by the funnel (both
    // public offer routes derive a key the same way) — refuse outright so a
    // sig harvested from a non-redeeming builder call (reschedule/voice
    // lookups sign with serviceKey '') can't clear this gate.
    //
    // Internal callback bookings skip the sig: their offer proof is the
    // CALLER's fresh single-day availability rebuild immediately before this
    // call (the same anti-forgery model reschedule-public.js uses for its
    // commits), and callbackVisit is unreachable from public POST bodies
    // (/confirm pins it null after the spread). Every transactional re-check
    // below — blackout, date bounds, geometry, conflict + global
    // occupancy — still runs for them. No separate policy tag is needed for
    // them either: reservice-public.js's buildAvailabilityForCustomer and
    // inspection-public.js's buildAvailabilityForLead both call
    // buildBookingAvailability in the SAME request, a few lines before this
    // createSelfBooking call, so that rebuild's capacityPlacement and this
    // preparedCapacity gate just below read bookInsertionOffersLive() (and
    // therefore the same env) microseconds apart — not across the signed
    // offer's 45-minute window a gate flip could actually straddle.
    //
    // `policy` (Codex round 2 P1 on PR #5231): binds the SAME insertion
    // policy the offer was minted under (buildBookingAvailability's
    // offerPolicy) — a GATE_BOOK_CAPACITY_COMMIT/GATE_SCHEDULING_CAPACITY
    // flip between mint and this verify fails the signature in either
    // direction (an insertion offer confirmed with the gate off, or an
    // append-only offer confirmed with it on) rather than silently
    // accepting a route-order promise this commit can't actually keep.
    let signedMakeRoom = false;
    if (!callbackVisit && (!serviceKey || !verifySlotOfferField({
      surface: 'booking',
      scopeId: '',
      serviceKey,
      locationKey: offerLocationKey,
      date: slotDateStr,
      startMinutes: timeToMin(slot_start),
      technicianId: technician_id || null,
      durationMinutes: duration,
      policy: bookOfferPolicyLive(slot_sig),
    }, slot_sig))) {
      signedMakeRoom = verifyMakeRoomOfferFallback({
        serviceKey,
        slotSig: slot_sig,
        offerParams: {
          surface: 'booking',
          scopeId: '',
          serviceKey,
          locationKey: offerLocationKey,
          date: slotDateStr,
          startMinutes: timeToMin(slot_start),
          technicianId: technician_id,
          durationMinutes: duration,
        },
      });
      if (!signedMakeRoom) {
        return { ok: false, status: 409, error: 'That time slot is no longer available — please pick your time again.' };
      }
    }
    const allowMakeRoomCommit = resolveMakeRoomCommitFlag(callbackVisit, signedMakeRoom);
    const callbackExpectedIdentity = callbackExpectedIdentityOf(callbackVisit);
    // Online-booking arrival grace (GATE_BOOK_ARRIVAL_GRACE, owner-approved
    // 2026-09-29): the EXACT grace that justified this offer. A signed offer
    // carries it as an HMAC-bound field (`<exp>.<grace>.<sig>`, verified just
    // above — never a live env re-read, so a grace change between offer and
    // confirm is inert for this one offer); an internal callback booking
    // (re-service, inspection) has no signed field — its offer proof is a
    // rebuild in the SAME request — so it reads the live value for this date,
    // which that rebuild used a few lines earlier. 0 = strict: the commit is
    // byte-identical to before this lane (no waiver, no grace bound).
    const offerGrace = confirmOfferGrace(callbackVisit, slotDateStr, slot_sig);

    // technician_id comes straight from the client (an opaque id echoed from
    // the availability response) — verify it names a real, active technician
    // before it drives advisory locks, the conflict predicate, and the
    // dispatch row. The shape guard keeps a non-UUID from throwing a
    // Postgres cast error (500) out of the lookup.
    if (technician_id) {
      const techIdStr = String(technician_id);
      const tech = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(techIdStr)
        ? await db('technicians').where('id', techIdStr).first('id', 'employment_status', 'field_dispatchable')
        : null;
      // Assignability (active employment AND field-dispatchable), not just the
      // legacy active flag — a tech who went prospective/office-only between
      // the offer and the confirm must not take the visit.
      if (!isAssignable(tech)) {
        return { ok: false, status: 400, error: 'That time slot is no longer available. Please pick another.' };
      }
    }

    // Estimate correlation (accept-retry lane): /book URLs minted by the
    // estimate accept-retry flow carry estimate_id=<uuid>, which the funnel
    // passes through as source_estimate_id so the booked visit traces back to
    // its estimate (scheduled_services.source_estimate_id — the same link an
    // estimate accept writes, feeding the deposit-credit roll-forward and the
    // accept flow's already-booked detection). Correlation only — it never
    // resolves identity (that stays with the token-proven estimate_id path).
    // Malformed shape → 400 (a crafted value must not reach the uuid cast);
    // well-formed but unknown → book UNLINKED (the column FKs estimates, and
    // a stale link must not block a real customer's booking).
    //
    // The link itself is decided AFTER the customer row resolves below: the
    // downstream consumers of scheduled_services.source_estimate_id
    // (already-booked retry detection, deposit-credit roll-forward) trust it
    // as "this customer's estimate", so an arbitrary well-formed UUID must
    // not attach someone ELSE's estimate to this booking. Here we only shape-
    // check (still pre-customer-insert, so the 400 can't strand a profile)
    // and fetch the estimate's ownership columns.
    let sourceEstimateId = null;
    let sourceEstimateRow = null;
    let pendingAcceptanceClaim = null;
    if (source_estimate_id) {
      const srcEstIdStr = String(source_estimate_id).trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(srcEstIdStr)) {
        return { ok: false, status: 400, error: 'Invalid estimate reference — please book again from your estimate link.' };
      }
      const srcEst = (estimate && String(estimate.id) === srcEstIdStr)
        ? estimate
        : await db('estimates').where('id', srcEstIdStr).first('id', 'customer_id', 'customer_phone', 'customer_email', 'status', 'terms_version');
      if (srcEst) {
        sourceEstimateRow = srcEst;
      } else {
        logger.warn(`[booking:confirm] source_estimate_id ${srcEstIdStr} matches no estimate — booking proceeds unlinked`);
      }
    }

    // Create customer from new_customer payload if none resolved. Runs AFTER
    // every no-customer-needed validation above: a rejection past this point
    // would strand the just-created profile, and the retry would then hit the
    // phone-already-on-file 409. (The transaction's SLOT_TAKEN
    // catch below rolls the profile back for the failures that can only be
    // detected under the advisory locks.)
    let createdCustomerId = null;
    // The parent customer_accounts row this request minted (none when the
    // contact attached to an existing account) — rolled back with the
    // profile on a refused booking, or each retry would strand another
    // unreachable account (codex #4667 r16 P2).
    let createdAccountId = null;
    if (willCreateCustomer) {
      // Account layer: attach-or-create so the new profile is login-complete
      // (portal refresh sessions FK customer_accounts). The phone-on-file gate
      // above means this almost always mints a fresh account. Lazy require:
      // admin-customers is a route module (load-cycle risk).
      const { ensureCustomerAccount } = require('./admin-customers');
      const { createDefaultCustomerRows } = require('../services/customer-default-rows');
      const account = await ensureCustomerAccount(db, {
        firstName: new_customer.first_name,
        lastName: new_customer.last_name || '',
        phone: normalizeUsPhoneLast10(rawSubmittedPhone) || phoneDigits,
        email: new_customer.email || null,
        exactUsPhone: true,
      });
      // Only an account this request PROVABLY minted (the helper's explicit
      // flag) is ever rolled back — never an existing profile-less account
      // that merely looks unmatched (pre-push audit P1).
      if (account?.accountId && account.created === true) createdAccountId = account.accountId;
      const [created] = await db('customers').insert(applyContactNormalization({
        account_id: account.accountId,
        is_primary_profile: !account.existingCustomer,
        profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
        first_name: new_customer.first_name,
        last_name: new_customer.last_name || '',
        phone: phoneDigits,
        email: new_customer.email || null,
        address_line1: stripInlineUnitFromLine(new_customer.address_line1, new_customer.address_line2) || null,
        address_line2: normalizeUnitLine(new_customer.address_line2) || null,
        city: new_customer.city || null,
        state: new_customer.state || 'FL',
        zip: new_customer.zip || null,
        latitude: new_customer.lat || null,
        longitude: new_customer.lng || null,
      })).returning('id');
      custId = created.id || created;
      createdCustomerId = custId;
      await createDefaultCustomerRows(db, custId);
    }

    const customer = await db('customers').where('id', custId).first();
    if (!customer) return { ok: false, status: 404, error: 'Customer not found' };

    // source_estimate_id ownership gate: only stamp the link when the
    // referenced estimate actually belongs to the customer this booking
    // resolved to — either it is already linked to this customer row, or
    // (not yet linked to any customer) its contact matches the booking's
    // contact: last-10-digit phone compare (estimates.customer_phone may be
    // freeform admin input or E.164 — same rule as estimate-public.js
    // phoneLast10), falling back to a case-insensitive email compare only
    // when the estimate carries no phone. A mismatch books UNLINKED with a
    // warn — same fail-open shape as the unknown-id path above, because a
    // stale or mistyped correlation must never block a real customer's
    // booking; it just must not let them claim someone else's estimate
    // (retry suppression, deposit-credit roll-forward).
    if (sourceEstimateRow) {
      const srcEstIdStr = String(sourceEstimateRow.id);
      let owned = false;
      if (sourceEstimateRow.customer_id) {
        owned = await estimateBelongsToCustomerAccount(db, sourceEstimateRow, customer);
      } else {
        const last10 = (v) => {
          const digits = String(v || '').replace(/\D/g, '');
          return digits.length >= 10 ? digits.slice(-10) : '';
        };
        const estPhone10 = last10(sourceEstimateRow.customer_phone);
        if (estPhone10) {
          owned = [customer.phone, new_customer?.phone].some((p) => last10(p) === estPhone10);
        } else {
          const estEmail = String(sourceEstimateRow.customer_email || '').trim().toLowerCase();
          const bookingEmails = [customer.email, new_customer?.email]
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(Boolean);
          owned = !!estEmail && bookingEmails.includes(estEmail);
        }
      }
      if (owned) {
        sourceEstimateId = srcEstIdStr;
        // A customer-less ACCEPTED estimate with a recorded acceptance
        // (phoneless one-time accept) now has a proven owner. The ownership
        // fan-out itself runs only AFTER the booking commits (see below):
        // a request that later 400s/409s must not attach a legal acceptance
        // record to a customer with no booking (pre-push Codex P1).
        if (!sourceEstimateRow.customer_id && sourceEstimateRow.status === 'accepted' && sourceEstimateRow.terms_version) {
          pendingAcceptanceClaim = { estimateId: srcEstIdStr, customerId: custId };
        }
      } else {
        logger.warn(`[booking:confirm] source_estimate_id ${srcEstIdStr} does not belong to booking customer ${custId} — booking proceeds unlinked`);
      }
    }

    // Estimate-token and phone-resolved paths never ran the address match, so
    // a submitted unit that disagrees with the resolved record's on-file unit
    // must fail closed here — never schedule Apt B's request against Apt A's
    // account. (A just-created customer already passed the payload guard.)
    if (!createdCustomerId && submittedUnitConflictsWithCustomer(customer, new_customer)) {
      return { ok: false, status: 400, error: 'The unit number doesn\'t match the one we have on file for this address.' };
    }

    // Returning booker supplying a unit their record lacks: attach it, but only
    // on a TOKEN-PROVEN path (unitBackfillAllowed — verified/share-token
    // estimate; never phone-on-file or the public address-only lookup, both of
    // which are knowledge anyone could hold), only when the submitted street
    // line matches the record (same rule as lead-webhook — never bolt a unit
    // onto a different address), and never when a legacy record already
    // carries the unit inline in address_line1 (double-store).
    // New customers already got it at insert.
    if (unitBackfillAllowed && !createdCustomerId && new_customer?.address_line2
        && !customer.address_line2 && !splitStreetLineUnit(customer.address_line1).unit) {
      const submittedUnit = normalizeUnitLine(new_customer.address_line2);
      if (submittedUnit && addressMatchesCustomer(customer, new_customer.address_line1, new_customer.zip, new_customer.address_line2)) {
        try {
          await db('customers').where('id', customer.id).update({ address_line2: submittedUnit });
          customer.address_line2 = submittedUnit;
        } catch (unitErr) {
          logger.warn(`[booking] could not persist unit for customer ${customer.id}: ${unitErr.message}`);
        }
      }
    }
    // Canonical seeding for EVERY resolved customer — a returning booker
    // whose record predates the prefs rows must get the same NULL marketing
    // flags + property_preferences as a fresh create; a bare insert here
    // would take the legacy true column defaults (fabricated marketing
    // consent) and skip property_preferences. Idempotent for the
    // just-created path above (onConflict-ignore).
    {
      const { createDefaultCustomerRows } = require('../services/customer-default-rows');
      await createDefaultCustomerRows(db, custId);
    }

    // A unit submitted on a no-backfill path must not vanish: the customer row
    // stays untouched, but the visit's notes and the confirmation still carry
    // the door the booker gave us. Empty when the record already has a unit,
    // when this booking just created the customer, or on a different street.
    const visitUnit = createdCustomerId ? '' : carriedVisitUnit(customer, new_customer);

    // (config / duration / slot geometry / technician were all validated
    // ABOVE, before the customer insert — see the willCreateCustomer block.)

    const confCode = generateConfirmationCode();

    // Resolve zone from city (best-effort, for reporting). A caller that names
    // the booking address its list resolved a zone from (callbackVisit.zoneAddress,
    // given this booking's own customer row) gets that zone: a city no zone lists
    // ('North Venice') takes the zone whose city its name contains, as its list
    // did. Only with the far-south funnel on (GATE_SOUTH_ZONE_DAY_FUNNEL): off, no
    // list resolved a zone, and the customer's city decides as before. The
    // customer's city also decides when that address resolves to no zone
    // (slot-zone.js leadBookingZone): a visit with no zone stamp is read later by
    // its customer's city. Every customer field the zone reads comes from this
    // booking's own row, which the fence below re-checks (owner rule B, pre-push
    // P1s on 3e6fd14320, 3b494d3581 and 5fc5e4d648).
    const zone = callbackVisit?.zoneAddress && funnelOn()
      ? (await leadBookingZone(db, callbackVisit.zoneAddress(customer), customer.city)).zone
      : (await db('service_zones').select('*')).find(z => (z.cities || []).some(c =>
        c.toLowerCase() === (customer.city || '').toLowerCase()
      )) || null;

    // ALLOWLIST, never echo: the persisted/displayed label derives from the
    // slot_sig-VERIFIED serviceKey first, then from allowlist-matching the
    // posted values, then from the server-side estimate row. A crafted
    // ?service_label= string ("FREE Termite Treatment call 941-…") must never
    // land on the confirmation page, owner SMS, or dispatch surfaces.
    // Internal callback bookings carry a server-owned catalog name (the
    // caller read it from the services row) — same trust level as the
    // allowlist labels, never client-influenced.
    // `let`, not `const`: a trusted palm-only wizard plan overrides this to
    // the quoted palm label below (codex #3504 r2) — still server-owned,
    // never a client echo.
    let resolvedServiceType = (callbackVisit && cleanBookingServiceLabel(callbackVisit.serviceType))
      || canonicalBookingServiceLabel(serviceKey)
      || canonicalBookingServiceLabel(quoted_service_label)
      || canonicalBookingServiceLabel(service_type)
      || cleanBookingServiceLabel(estimate?.services?.[0])
      || cleanBookingServiceLabel(estimate?.service_type)
      || 'General Pest Control';

    // Pay-per-application (gated by bookingPayAtVisit): resolve a per-application
    // price so the booked visit + its inherited recurring follow-ups carry
    // `estimated_price` + payment_method_preference='pay_at_visit' — the same
    // fields an estimate accept sets on its recurring visits, so the existing
    // completion → invoice → /pay path bills each visit. Best-effort: an
    // unresolvable price leaves the booking price-less (today's behavior). No
    // charge or card capture happens here; billing rides completion.
    let visitPrice = null;
    let followUpVisitPrice = null;
    let paymentPref = null;
    // Quote GENERATION the trusted wizard pricing was read from (the
    // draft's updated_at at pricing time) — stamped on the parent so the
    // stranded-activation recovery has parent-owned, immutable proof of
    // which generation of the reusable draft this visit was booked from
    // (codex #3504 r22–r24 P0s; migration 20260827000001).
    let sourceEstimateGeneration = null;
    // Non-pest wizard series plan (owner GO 2026-08-26): resolved from the
    // TRUSTED handoff estimate below; non-null drives series seeding + the
    // pricing divisor for e.g. a monthly-12 mosquito plan.
    let wizardSeriesPlan = null;
    if (payAtVisit) {
      try {
        const { resolveBookingVisitPrice } = require('../services/booking-pay-at-visit');
        // Bind the price to the booked SERVICE: only stamp when the priced
        // estimate's recurring service is the same service that was booked, so a
        // crafted/stale payload can't pair one service's booking with another
        // service's price. service_type is client-influenced, hence the bind.
        const bookedServiceKey = RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType });
        // The family the wizard plan/pricing binds to — the signed funnel
        // key, except palm-only quotes (resolved from the trusted estimate
        // below; see wizardPlanServiceKey).
        let wizardPlanKey = bookedServiceKey;
        // Bind the pricing cadence to the ACTUAL series this route creates, NOT
        // the client's recurring_pattern: a quarterly (4-visit) pest series is
        // seeded ONLY under this exact condition (mirrors
        // shouldSeedQuarterlyPestFollowUps below); every other booking creates a
        // single visit with no recurring series → no cadence → fail closed. So a
        // crafted recurring_pattern:'monthly' can't inflate the divisor and
        // underbill — bookingVisits is 4 or nothing.
        const willSeedQuarterlyPestSeries = !isOneTimeBookingSource(source)
          && RecurringAppointmentSeeder.normalizeRecurringPattern(recurring_pattern) === 'quarterly'
          && bookedServiceKey === 'pest_control'
          // Mirror the seeding gate's signed-service bind (see below): the
          // pricing divisor must track the series that is actually created.
          && RecurringAppointmentSeeder.serviceKeyFor({ service_type: serviceKey }) === 'pest_control';
        let bookingVisits = willSeedQuarterlyPestSeries ? 4 : null;
        // Pay-at-visit prices from the quote→book handoff estimate
        // (pricing_estimate_id) — deliberately SEPARATE from the identity
        // `estimate_id`. A quote-wizard draft is linked to a customer by
        // UNVERIFIED phone/email, so trusting it for identity would let anyone
        // who knows a phone book + price under that customer. Identity is
        // resolved by the normal verified path above; here we price ONLY when
        // the handoff token is valid AND the handoff estimate belongs to the
        // resolved customer — so a forged/borrowed id can't price a booking from
        // someone else's quote.
        const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
        // Verify the HMAC BEFORE touching the DB: pricing_estimate_id is a raw
        // public-URL value, and the token is bound to the exact id string, so a
        // forged/malformed id (which would otherwise throw a Postgres uuid cast
        // error from the lookup) fails the cheap constant-time check first and
        // never reaches a query.
        const handoffTokenValid = !!pricing_estimate_id
          && verifyEstimateHandoffToken(pricing_estimate_id, estimate_token);
        const pricingEstimate = handoffTokenValid
          ? await db('estimates').where('id', pricing_estimate_id).first()
          : null;
        // Re-check the CURRENT estimate is still handoff-eligible: a wizard draft
        // is refreshed IN PLACE on re-runs, so a token minted while the quote was
        // residential/recurring must not price a snapshot that has since become
        // commercial or manual-quote (both excluded from the exposure gate).
        // status must still be 'draft': tokens are minted only for refreshable
        // wizard drafts, so once staff promote the same estimate (sent/accepted/
        // declined) a not-yet-expired token must not stamp pricing from a quote
        // that is no longer the live self-serve draft.
        // Shape eligibility of the CURRENT stored draft — shared predicate
        // with the customers-only gate pass above (wizardDraftSelfServeBookable:
        // wizard source, still 'draft', not commercial/manual, not mixed
        // recurring+one-time, no bed-bug line). The wizard refreshes drafts in
        // place, so a token minted while the quote was residential/recurring
        // must not price a snapshot that has since changed shape — mixed
        // billing in particular would stamp the recurring per-visit price
        // while every one-time add-on silently vanishes from the series'
        // billing (an undercharge).
        const { wizardDraftSelfServeBookable: pricingShapeEligible } = require('../services/booking-pay-at-visit');
        const pricingEstimateEligible = pricingShapeEligible(pricingEstimate);
        const pricingTrusted = handoffTokenValid
          && pricingEstimateEligible
          && await estimateBelongsToCustomerAccount(db, pricingEstimate, customer);
        // The verified LINKED-estimate path (/book/:estimateToken posts
        // estimate_id) still prices as it did before the handoff landed: that
        // estimate resolved identity above (non-quote_wizard only), so pricing
        // it is the same trust — customer-matched so a crafted estimate_id +
        // customer_id pair can't stamp another customer's price.
        const linkedEstimatePriceable = !!estimate
          && estimate.source !== 'quote_wizard'
          && await estimateBelongsToCustomerAccount(db, estimate, customer);
        // NON-pest wizard series: the quote's own cadence supplies the
        // divisor, under the same trust (token + shape + customer match)
        // and the same signed-service bind the pest rule uses — and ONLY
        // when the seeding branch below will actually create that series,
        // so the divisor always tracks a real series (pest stays
        // 4-or-nothing).
        if (!bookingVisits && pricingTrusted
          && !isOneTimeBookingSource(source)
          && bookedServiceKey && bookedServiceKey !== 'pest_control'
          && RecurringAppointmentSeeder.serviceKeyFor({ service_type: serviceKey }) === bookedServiceKey) {
          const { resolveWizardSeriesPlan, wizardPlanServiceKey } = require('../services/booking-pay-at-visit');
          // Palm-only quotes ride the SIGNED tree_shrub funnel service for
          // availability while quoting Palm Injections (public-quote's
          // bookingServiceId mapping) — the plan/pricing family follows the
          // trusted estimate's own line, or palm never resolves a plan
          // (codex #3504 r2 P1). Availability scope stays the signed key.
          wizardPlanKey = wizardPlanServiceKey(pricingEstimate, bookedServiceKey);
          wizardSeriesPlan = resolveWizardSeriesPlan(pricingEstimate, wizardPlanKey);
          if (wizardSeriesPlan?.pattern === 'seasonal_feb_oct') {
            // The generic /book availability does not know the cadence and
            // can offer Nov-Jan dates; seeding seasonal_feb_oct from a
            // winter parent would count a prohibited out-of-season visit
            // as visit one and produce only 8 in-season follow-ups (the
            // estimate-slot flow filters these dates for exactly this
            // reason). Fail closed to a single office-scheduled visit.
            const startMonth = Number(String(slot_date).slice(5, 7));
            if (!(startMonth >= 2 && startMonth <= 10)) wizardSeriesPlan = null;
          }
          if (wizardSeriesPlan) {
            bookingVisits = wizardSeriesPlan.visits;
            if (wizardPlanKey === 'palm_injection') {
              // Persist what was QUOTED, not the funnel vehicle: the parent's
              // service_type drives the duplicate-series guard family and the
              // under-lock activation re-resolution, and a palm series filed
              // as tree_shrub would both miss palm duplicates and block a
              // real tree/shrub series later. Server-owned constant — the
              // client's quoted_service_label is never echoed.
              resolvedServiceType = 'Palm Injections';
            }
            // (Termite/rodent bait never reach here: the resolver's
            // seedable-family allowlist fails them closed to today's
            // single-visit office-converted behavior — codex #3504 r5.)
          }
        }
        const priced = pricingTrusted
          ? resolveBookingVisitPrice({ estimate: pricingEstimate, serviceKey: wizardPlanKey, bookingVisits })
          : (linkedEstimatePriceable
            ? resolveBookingVisitPrice({ estimate, serviceKey: bookedServiceKey, bookingVisits })
            : null);
        if (priced) {
          // Anchored split: the parent (first) visit absorbs the remainder
          // cents; seeded follow-ups bill the even quotient, so the 4-visit
          // year sums to the quoted annual exactly (no penny drift).
          visitPrice = priced.amount;
          followUpVisitPrice = priced.followUpAmount ?? priced.amount;
          paymentPref = 'pay_at_visit';
          sourceEstimateGeneration = pricingTrusted && pricingEstimate?.updated_at ? pricingEstimate.updated_at : null;
          // Server-side correlation for TRUSTED wizard pricing (codex
          // #3504 r7 hook P0): the parent's source_estimate_id is the
          // binding every activation/recovery surface keys off (activation
          // priced-state check, crash-retry replay bind, stranded-recovery
          // sweep join, fee machinery) — but the client's source_estimate_id
          // field is a SEPARATE optional input. An omitted/substituted
          // value would mint an annual/N-priced visit whose activation
          // stale-skips and whose stranded shape the sweep can never find.
          // The HMAC-verified, customer-matched pricing draft IS the
          // correlation; never trust the client field for it.
          if (pricingTrusted) sourceEstimateId = String(pricing_estimate_id);
        }
      } catch (err) {
        logger.warn(`[booking:confirm] pay-at-visit price resolution failed for customer=${custId}: ${err.message}`);
      }
    }

    // Conflict re-check + both inserts ride one transaction, serialized per
    // customer+day: a double-submit (button double-tap, client retry)
    // otherwise mints two parents — and two seeded quarterly series — and a
    // partial failure could leave a booking without its dispatch row.
    // Pest-series seeding condition — computed BEFORE the booking
    // transaction (owner ruling 2026-08-27) so the duplicate-kept
    // disposition can be decided atomically with the visit's creation.
    const requestedRecurringPattern = RecurringAppointmentSeeder.normalizeRecurringPattern(recurring_pattern);
    const isOneTimeEstimateBooking = isOneTimeBookingSource(source);

    // Public self-booking books only the single requested visit. It does NOT create a
    // recurring WaveGuard series or activate a plan (owner policy: a WaveGuard plan is
    // set up explicitly via admin/estimate/payment, not from a public booking — so we
    // never seed future visits that would have no plan and no per-visit price to bill).
    // The quarterly-pest follow-up seeder below is the pre-existing exception and runs
    // independently of WaveGuard plan state.
    // Bind seeding to the SIGNED service, not just the client label. The
    // slot_sig HMAC above proved `serviceKey` was the service actually
    // OFFERED, whereas resolvedServiceType comes from the unsigned
    // quoted_service_label — so a crafted label of "pest control" on a
    // signed MOSQUITO slot must not conjure a 4-visit quarterly pest series.
    // Both must independently map to pest_control (a legit quarterly pest
    // booking signs pest and labels pest, so this only tightens the gate).
    // Composite-aware: a multi-service booking whose SIGNED key includes
    // pest_control is a pest booking for series purposes — serviceKeyFor's
    // regex order would otherwise classify "mosquito+pest_control" (or the
    // joined label) as mosquito and silently drop the quarterly series the
    // customer just bought (#2957 codex P1). Component check runs on the
    // signed key ONLY — the label side stays serviceKeyFor so a crafted
    // label still can't conjure a pest series from a non-pest signature.
    const signedKeyComponents = String(serviceKey || '').split('+').filter(Boolean);
    const signedServiceKeyIsPest = signedKeyComponents.includes('pest_control')
      || RecurringAppointmentSeeder.serviceKeyFor({ service_type: serviceKey }) === 'pest_control';
    const resolvedLabelIsPest = signedKeyComponents.length > 1
      ? String(resolvedServiceType || '').toLowerCase().includes('pest control')
      : RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType }) === 'pest_control';
    const shouldSeedQuarterlyPestFollowUps =
      !isOneTimeEstimateBooking
      && requestedRecurringPattern === 'quarterly'
      && signedServiceKeyIsPest
      && resolvedLabelIsPest;
    // Set inside the booking transaction when the customer already has an
    // active pest series: the new visit is kept as a deliberate one-off,
    // stamped reconciled at birth, and the post-commit seeding is skipped.
    let pestDuplicateKeptAtBooking = null;
    let txResult;
    try {
      // Pre-fence fingerprint for the rung-6 revalidation inside the
      // transaction (r31): zone, pricing, unit, and the intent phone were
      // all derived from pre-lock customer state — if a merge-undo wins
      // the fence and clears an inherited address/contact, the booking
      // must retry against live state, not commit on stale assumptions.
      const COMMS_FINGERPRINT_COLS = [
        'account_id', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'phone',
        ...[1, 2, 3].flatMap((n) => {
          const pfx = n === 1 ? 'service_contact' : `service_contact${n}`;
          return [`${pfx}_name`, `${pfx}_phone`, `${pfx}_email`, `${pfx}_role`];
        }),
      ];
      const commsFingerprint = (r) => COMMS_FINGERPRINT_COLS.map((c) => r?.[c] || '').join('|');
      // Snapshot every estimate the visit will stamp before entering the
      // scheduling transaction. Its current owner contributes a comms fence
      // below; after that fence the estimate row and owner account are held
      // FOR SHARE through the visit insert. A merge undo therefore either
      // finishes its repoint before this snapshot is revalidated or waits for
      // the booking to commit — it cannot change the owner after our check.
      const stampedEstimateRefs = [...new Set([estimate?.id, sourceEstimateId].filter(Boolean).map(String))];
      const estimateOwnershipSnapshots = await loadEstimateOwnershipSnapshots(db, stampedEstimateRefs);
      const estimateOwnershipById = new Map(estimateOwnershipSnapshots.map(snapshot => [snapshot.id, snapshot]));
      const preFenceCustomer = custId
        ? await db('customers').where({ id: custId }).first('id', ...COMMS_FINGERPRINT_COLS, 'latitude', 'longitude')
        : null;
      // A genuine re-service rebuilds availability from the customer's
      // server-owned address just before calling this commit path. Preserve
      // that same fallback when the legacy profile has no saved pin. The
      // assessment caller already supplies expectedLocation from its own
      // resolved/fenced property flow, so it must not trigger a second,
      // potentially divergent geocode here. A booking from an estimate's page
      // (callbackVisit.estimateGuard: commercial-first-visit.js,
      // estimate-assessment-public.js) offers its times at
      // customerBookingLocation, which is this same fallback, so it resolves
      // here too and its expectedLocation fence checks the re-derived pin
      // (Codex #6869 P1).
      const shouldResolveMissingBookingLocation = !callbackVisit || callbackVisit.isCallback !== false || !!callbackVisit.estimateGuard;
      const preloadedBookingLocation = shouldResolveMissingBookingLocation
        ? await preloadBookingLocation(preFenceCustomer)
        : null;
      // Spend the traffic budget before scheduling locks. The verifier below
      // reuses this request-local travel object only when the locked route's
      // fingerprint still matches, and never makes a provider request.
      let preparedCapacity = null;
      if (technician_id && bookCapacityCommitLive() && capacityEnabled()) {
        const preparedPin = storedBookingPin(preFenceCustomer)
          || storedBookingPin({
            latitude: preloadedBookingLocation?.lat,
            longitude: preloadedBookingLocation?.lng,
          })
          || storedBookingPin({ latitude: bookingLat, longitude: bookingLng });
        const { prepareArrivalCapacity } = require('../services/scheduling/arrival-route');
        preparedCapacity = await prepareArrivalCapacity({
          date: slotDateStr,
          technicianId: technician_id,
          prospective: {
            lat: preparedPin?.lat ?? null,
            lng: preparedPin?.lng ?? null,
            estimated_duration_minutes: duration,
            service_type: resolvedServiceType,
          },
          windowStart: slot_start,
          windowEnd: endTime,
          durationMinutes: duration,
        });
      }
      txResult = await db.transaction(async (trx) => {
      // RUNG 1 — date-wide occupancy lock, FIRST (see the ORDERING CONTRACT
      // in services/scheduling/occupancy.js). This path's own conflict gate
      // below is zone/tech-scoped, but the row it inserts is counted by the
      // GLOBAL tech-blind check the rebooker and the zone-null confirm run.
      // Without this lock our uncommitted insert is invisible to them: they
      // pass their check and commit an overlapping visit on top of it. Taken
      // before the customer/tech/zone/day-cap locks below so every writer in
      // the family acquires the same rungs in the same order.
      const { bookedVisitOrLiveHold } = require('../services/scheduling/reservation-occupancy');
      const { acquireOccupancyLock, findConflictingVisits } = require('../services/scheduling/occupancy');
      await acquireOccupancyLock(trx, slotDateStr);
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['self-booking-confirm', `${custId}:${slotDateStr}`],
      );
      // The customer-keyed lock above only serializes a double-submit —
      // two DIFFERENT customers confirming the same slot can still both
      // pass the overlap check under READ COMMITTED. Tech bookings take
      // BOTH locks: tech:date serializes against slot-reservation and
      // rebooker, zone:date serializes against the zone-capacity writers
      // (availability.confirmBooking and no-tech confirms here). Lock
      // order is fixed (date → customer → tech → zone → day-cap, the
      // global order) so concurrent confirms can't deadlock.
      const zoneSlug = zone?.zone_name?.split('/')[0]?.trim()?.toLowerCase() || null;
      if (technician_id) {
        if (preparedCapacity) {
          // verifyArrivalCapacity fingerprints selected AND unassigned stops.
          // Dispatch moves a stop to unassigned while holding its source-day
          // and unassigned-day fences, so hold both in the shared canonical
          // order before any row lock and through verification + insertion.
          const { lockTechDays } = require('../services/scheduling/tech-day-lock');
          await lockTechDays(trx, [
            { techId: technician_id, date: slotDateStr },
            { techId: null, date: slotDateStr },
          ]);
        } else {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['slot-reserve', `${technician_id}:${slotDateStr}`],
          );
        }
      }
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['slot-reserve', `zone:${zone?.id || 'unknown'}:${slotDateStr}`],
      );
      // The county-roll ADDRESS-VERDICT contact-pair locks, BEFORE the
      // customer-comms fence (pre-push audit P1 after r41): the staff
      // revision of a flagged draft and the website publication both take
      // address-verdict first and customer-comms after, so this booking's
      // former comms → address-verdict order could deadlock against them.
      // Pair identities are read here (reads, not evidence); the verdict
      // itself is still judged after the comms fence, before any row is
      // written.
      let contactEmail = null;
      let namedPairEmail = null;
      let namedPairPhone = null;
      let customerPairEmail = null;
      let customerPairPhone = null;
      const reconcilePairs = [];
      {
      // The contact pair's email: the form's, else the email of the lead
      // the link NAMES — a bare /book?lead=<id> link with the optional
      // email cleared must still be judged against the newer flagged
      // lead a repeat lookup minted for the same phone and premise
      // (codex r28 P1). The named lead's email is an identity, not
      // evidence, so it is read before the lock.
      contactEmail = String(new_customer?.email || '').trim() || null;
      // …and the named lead's STORED pair, always (codex r37 P1): the form
      // lets the visitor edit both fields, so a newer flagged lead under
      // the original pair must still be judged — this pair is negative-
      // only evidence (it can refuse, never clear).
      if (LEAD_ID_RE.test(String(lead_id || ''))) {
        const namedLead = await trx('leads').where({ id: String(lead_id) }).whereNull('deleted_at').first('email', 'phone');
        namedPairEmail = String(namedLead?.email || '').trim() || null;
        namedPairPhone = String(namedLead?.phone || '').replace(/\D/g, '') || null;
        if (!contactEmail) contactEmail = namedPairEmail;
      }
      // …and the RESOLVED customer's stored pair when the form supplied no
      // contact (an authenticated or reservice booking carries the account,
      // not new_customer): the stored premise it books can still carry a
      // matching flagged lead (codex r37 P1).
      // …ALWAYS, not only when the form omitted a field: a confirm that
      // changes either contact value would otherwise skip the stored pair
      // and a flagged lead under it (codex r39 P1).
      if (custId) {
        const storedCustomer = await trx('customers').where({ id: custId }).whereNull('deleted_at').first('email', 'phone');
        customerPairEmail = String(storedCustomer?.email || '').trim() || null;
        customerPairPhone = String(storedCustomer?.phone || '').replace(/\D/g, '') || null;
      }
      if (contactEmail && phoneDigits) reconcilePairs.push([contactEmail, phoneDigits]);
      if (customerPairEmail && customerPairPhone && !reconcilePairs.some(([e, p]) => e.toLowerCase() === customerPairEmail.toLowerCase() && p.slice(-10) === customerPairPhone.slice(-10))) {
        reconcilePairs.push([customerPairEmail, customerPairPhone]);
      }
      if (namedPairEmail && namedPairPhone && !reconcilePairs.some(([e, p]) => e.toLowerCase() === namedPairEmail.toLowerCase() && p.slice(-10) === namedPairPhone.slice(-10))) {
        reconcilePairs.push([namedPairEmail, namedPairPhone]);
      }
      {
        const { contactPairLockKey } = require('../services/lead-address-unverified');
        // Both pairs' locks, in deterministic key order.
        const keys = [...new Set(reconcilePairs.map(([e, p]) => contactPairLockKey(e, p)))].sort();
        for (const key of keys) {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['address-verdict', key]);
        }
      }
      }
      // Rung 6 (occupancy.js ORDERING CONTRACT): the appointment insert
      // below resolves its comms recipients LIVE from the customer row, so
      // it must serialize against a concurrent customer-merge undo's
      // absence probes — after the scheduling rungs, BEFORE every row lock.
      // The consultation page fences EVERY profile its lead touches. Estimate
      // ownership adds the current owner of every estimate this visit will
      // stamp. Take the whole set in canonical id order before any customer
      // or estimate row lock: merge undo takes the estimate owner's same
      // customer-comms fence before it can repoint that estimate, so the
      // ownership check below stays true through the final insert.
      const commsFenceIds = new Set(
        [custId, ...estimateOwnershipSnapshots.map(snapshot => snapshot.customerId)]
          .filter(Boolean)
          .map(String),
      );
      if (typeof callbackVisit?.leadDedupe?.fenceIds === 'function') {
        for (const id of await callbackVisit.leadDedupe.fenceIds(trx)) {
          if (id) commsFenceIds.add(String(id));
        }
      }
      for (const id of [...commsFenceIds].sort()) await lockCustomerComms(trx, id);
      if (custId) {
        const freshBookingCustomer = await trx('customers')
          .where({ id: custId }).forShare()
          .first('id', ...COMMS_FINGERPRINT_COLS, 'latitude', 'longitude');
        // The zone (the far-south truck check below and the visit's stamp) read this booking's customer row before
        // the pre-fence snapshot: its city, and for the lead link its whole address. The fingerprint cannot see an
        // edit between those two reads, so with the funnel on (GATE_SOUTH_ZONE_DAY_FUNNEL) the locked row's address
        // must be the address the zone read (owner rule B, pre-push P1s on 7cdf34198a and 5fc5e4d648); with it off
        // the zone is only the stamp it always was.
        if (!freshBookingCustomer || commsFingerprint(freshBookingCustomer) !== commsFingerprint(preFenceCustomer)
          || (funnelOn() && JSON.stringify(bookingAddressStamp(freshBookingCustomer)) !== JSON.stringify(bookingAddressStamp(customer)))) {
          throw Object.assign(new Error('Your account details just changed — please refresh and book again.'), {
            statusCode: 409,
            isOperational: true,
            code: 'CUSTOMER_CHANGED_RETRY',
          });
        }
        if (contactLinkedHandoff) {
          await assertContactLinkedHandoffProvisional(trx, {
            handoff: contactLinkedHandoff,
            pricingEstimateId: pricing_estimate_id,
            slotDate: slot_date,
            slotStart: slot_start,
            newCustomer: new_customer,
          });
        }
        let freshPin = storedBookingPin(freshBookingCustomer);
        const missingPinUnchanged = ['latitude', 'longitude'].every(
          column => (freshBookingCustomer[column] ?? null) === (preFenceCustomer[column] ?? null),
        );
        if (shouldResolveMissingBookingLocation && !freshPin && missingPinUnchanged && !storedBookingPin(preFenceCustomer)) {
          // A customer can have server-built availability without a saved
          // pin. Preserve that resolved location, but only while the same
          // address/missing pair still holds. Never resurrect a cleared pin
          // or bypass a staff review recorded while the lookup was running.
          const reviewed = await require('../services/customer-geocode-review').reviewedServiceLocation({
            customer_id: custId, ...bookingAddressStamp(freshBookingCustomer),
          }, trx);
          const resolved = reviewed ? reviewed.location : preloadedBookingLocation;
          freshPin = storedBookingPin({ latitude: resolved?.lat, longitude: resolved?.lng });
          if (freshPin) {
            bookingLocationStamp = { ...freshPin, ...bookingAddressStamp(freshBookingCustomer) };
          }
        }
        bookingLat = freshPin?.lat ?? null;
        bookingLng = freshPin?.lng ?? null;
        // Public offers bind the pin on the same rounded grid used by the
        // availability response. A move to another grid cell invalidates the
        // offer. An exact correction inside the same cell can still drive the
        // overlap check; when a traffic proof was prepared, the exact-point
        // comparison below requires a fresh offer instead.
        // Re-service callbacks have no signed location key. They still must
        // refuse an invalidated/held fallback, including when capacity is off
        // or no technician is bound; a null pin cannot reach the visit insert.
        if ((shouldResolveMissingBookingLocation && !freshPin)
          || (!callbackVisit && bookingOfferLocationKey(bookingLat, bookingLng) !== offerLocationKey)) {
          throw Object.assign(new Error('Your address just changed — please pick a time again.'), {
            statusCode: 409,
            isOperational: true,
            code: 'LOCATION_CHANGED_RETRY',
          });
        }
        // The prepared traffic legs are exact-coordinate inputs. A profile
        // correction inside the public signature's rounded grid is safe for
        // overlap-only commits, but cannot reuse traffic prepared for the old
        // point. Retry before verify instead of certifying a different door.
        const preparedPoint = preparedCapacity?.options?.prospective;
        if (preparedPoint
          && (Number(preparedPoint.lat) !== bookingLat || Number(preparedPoint.lng) !== bookingLng)) {
          throw Object.assign(new Error('Your address just changed — please pick a time again.'), {
            statusCode: 409,
            isOperational: true,
            code: 'LOCATION_CHANGED_RETRY',
          });
        }
        // callbackVisit.expectedLocation (consultation page only, Codex #4737
        // r5 P1): the location the caller validated the slot for must still be
        // the customer's, checked under this fence — another commit can have
        // replaced the address after the caller's own lock released.
        if (callbackVisit?.expectedLocation) {
          const same = (a, b) => a != null && Math.abs(parseFloat(a) - Number(b)) < 1e-6;
          if (!same(bookingLat, callbackVisit.expectedLocation.lat) || !same(bookingLng, callbackVisit.expectedLocation.lng)) {
            throw Object.assign(new Error('Your address just changed — please pick a time again.'), {
              statusCode: 409,
              isOperational: true,
              code: 'LOCATION_CHANGED_RETRY',
            });
          }
        }
        // Estimate linkage revalidates under the fence too (r35): a
        // journaled estimate a merge-undo just returned no longer belongs
        // to this customer — stamping estimate_id/source_estimate_id and
        // pay-at-visit pricing onto the visit would re-split what the
        // undo restored (pricingEstimate is always one of these two rows).
        // Only refs the insert actually STAMPS are checked: an unowned
        // source estimate already books UNLINKED (fail-open ownership
        // gate above), and revalidating its row here would 409 a booking
        // that stamps nothing from it.
        for (const estRef of stampedEstimateRefs) {
          if (!await validateEstimateOwnershipUnderLock(
            trx,
            estimateOwnershipById.get(estRef),
            freshBookingCustomer,
          )) {
            throw Object.assign(new Error('Your quote was just updated — please refresh and book again.'), {
              statusCode: 409,
              isOperational: true,
              code: 'CUSTOMER_CHANGED_RETRY',
            });
          }
        }
      }

      // The county-roll address verdict, rechecked UNDER ROW LOCKS held
      // through this transaction — the unlocked reads above can observe a
      // clean draft / lead while a concurrent /calculate commits the flag
      // before the appointment rows below are inserted (pre-push audit
      // P1 on #4667). The ROW locks below are taken AFTER every scheduling
      // rung and the customer-comms lock (the ordering contract in
      // scheduling/occupancy.js: a merge-undo holds comms before it locks
      // journaled estimates — locking the estimate first would deadlock
      // against it), and BEFORE either booking row is written; the route
      // maps ADDRESS_UNVERIFIED to the same 409 as the early checks.
      {
        const { recoverAddressUnverified, flagCoversAddress } = require('../services/lead-address-unverified');
        const parseData = (v) => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);
        const refuse = () => {
          throw Object.assign(new Error('County records could not confirm this house number. Our office will verify the address with you before scheduling.'), {
            statusCode: 409, isOperational: true, code: 'ADDRESS_UNVERIFIED',
          });
        };
        // The contact-pair advisory lock is taken BEFORE any estimate row
        // lock — the same order the lookup stage and /calculate use
        // (advisory lock, then estimate rows), so a flagged lookup
        // withdrawing this draft and this confirm cannot deadlock (codex
        // r19 P2).
        // The contact pairs and their advisory locks were taken ABOVE, before
        // the customer-comms fence (pre-push audit P1 after r41).
        // The customer row BEFORE the DRAFT estimate row (codex r38 P2): the
        // Customer 360 edit and the website publication lock the customer
        // first and then the draft, so the reverse order here would
        // deadlock a booking against them. Only the draft handoff — a
        // PUBLISHED row (the share-token entry) is locked estimate-first by
        // acceptance and the service-mix mutations, so that path keeps the
        // estimate-first order (codex r39 P1). A re-lock later is a no-op.
        if (custId && pricing_estimate_id && estimate_token) {
          await trx('customers').where({ id: custId }).forUpdate().first('id');
        }
        if (pricing_estimate_id && estimate_token) {
          const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
          if (verifyEstimateHandoffToken(pricing_estimate_id, estimate_token)) {
            const lockedDraft = await trx('estimates').where({ id: pricing_estimate_id }).forUpdate().first('estimate_data');
            if (parseData(lockedDraft?.estimate_data)?.addressUnverified === true) refuse();
          }
        }
        // The share-token estimate entry (estimate_id + estimate_share_token)
        // resolves a customer from the estimate itself; its own stored
        // verdict is rechecked under the row lock too (pre-push audit P1).
        if (estimate?.id && estimate_share_token && String(estimate.token || '') === String(estimate_share_token)) {
          const lockedShared = await trx('estimates').where({ id: estimate.id }).forUpdate().first('estimate_data');
          if (parseData(lockedShared?.estimate_data)?.addressUnverified === true) refuse();
        }
        // The premise being booked: the submitted new-customer address, else
        // the resolved customer's on-file address (an existing customer
        // booking without an address payload — pre-push audit P1).
        let submitted = new_customer?.address_line1 ? {
          line1: new_customer.address_line1, city: new_customer.city, state: new_customer.state, zip: new_customer.zip,
        } : null;
        if (!submitted && custId) {
          const onFileCustomer = await trx('customers').where({ id: custId }).first('address_line1', 'city', 'state', 'zip');
          if (onFileCustomer?.address_line1) {
            submitted = { line1: onFileCustomer.address_line1, city: onFileCustomer.city, state: onFileCustomer.state, zip: onFileCustomer.zip };
          }
        }
        // Serialized with /calculate's verdict publication on the same
        // contact pair (codex r11 P1): a flag being persisted for this
        // email + phone lands before or after this whole recheck, never
        // as a phantom row in between.
        const { cleanVerdictCovers } = require('../services/lead-address-unverified');
        // Newest clean verdict for this premise across the contact pair —
        // computed FIRST so the lead-named flag below can be superseded by
        // it too (codex r11 P2).
        // …PER contact pair (codex r41 P1): a clean verdict a visitor just
        // earned under a different email + phone must not supersede the
        // flag an older link's pair still carries for the same premise —
        // only evidence from the SAME pair supersedes that pair's flag.
        const pairKeyOf = (row) => `${String(row?.email || '').toLowerCase()}|${String(row?.phone || '').replace(/\D/g, '').slice(-10)}`;
        const newestCleanByPair = new Map();
        let contactSnapshots = [];
        if (submitted && reconcilePairs.length) {
          const contactLeads = await trx('leads')
            .whereNull('deleted_at')
            .where((q) => {
              for (const [e, p] of reconcilePairs) {
                q.orWhere((pair) => pair
                  .whereRaw('LOWER(email) = ?', [e.toLowerCase()])
                  .whereRaw("right(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [p.slice(-10)]));
              }
            })
            .whereRaw("(extracted_data->'address_unverified' IS NOT NULL OR extracted_data->'address_verdict' IS NOT NULL)")
            .forUpdate()
            .select('id', 'email', 'phone', 'extracted_data');
          contactSnapshots = contactLeads
            .map((row) => ({ pairKey: pairKeyOf(row), snap: parseData(row.extracted_data) }))
            .filter((entry) => entry.snap);
          // The lead the link NAMES is judged on the unit-insensitive
          // premise alone (a staff confirmation of a street-only intake
          // carries no locality); other leads need the complete locality
          // (codex r20 P1) — the same rule /calculate and the lookup apply.
          const namedLeadId = LEAD_ID_RE.test(String(lead_id || '')) ? String(lead_id) : null;
          for (const row of contactLeads) {
            const own = namedLeadId != null && String(row.id) === namedLeadId;
            const snap = parseData(row.extracted_data);
            if (!snap || !cleanVerdictCovers(snap, submitted, { requireLocality: !own })) continue;
            const at = Date.parse(snap.address_verdict?.at || '') || 0;
            const key = pairKeyOf(row);
            newestCleanByPair.set(key, Math.max(newestCleanByPair.get(key) || 0, at));
          }
        }
        if (LEAD_ID_RE.test(String(lead_id || '')) && submitted) {
          const lockedLead = await trx('leads').where({ id: String(lead_id) }).whereNull('deleted_at').forUpdate().first('email', 'phone', 'extracted_data');
          const flag = recoverAddressUnverified(parseData(lockedLead?.extracted_data));
          const cleanForPair = lockedLead ? (newestCleanByPair.get(pairKeyOf(lockedLead)) || 0) : 0;
          if (flag && flagCoversAddress(flag, submitted) && !(cleanForPair && cleanForPair > (Date.parse(flag.flagged_at || '') || 0))) refuse();
        }
        // The CURRENT contact-and-premise verdict too, not only the lead
        // the link names: a repeat lookup mints a NEW lead whose flag
        // commits before the shared draft is re-locked, and an old link
        // confirming in that window would see only the older clean lead
        // (codex r9 P1). Both typed contact factors bind the lookup.
        if (submitted && contactSnapshots.length) {
          for (const { pairKey, snap } of contactSnapshots) {
            const flag = recoverAddressUnverified(snap);
            // Stamped flags only across leads (an unstamped one would match
            // any address) — pre-push audit P1.
            if (!flag || !flag.address_line1 || !flagCoversAddress(flag, submitted)) continue;
            const flaggedAt = Date.parse(flag.flagged_at || '') || 0;
            const cleanForPair = newestCleanByPair.get(pairKey) || 0;
            if (cleanForPair && cleanForPair > flaggedAt) continue;
            refuse();
          }
        }
      }


      // Free re-service lane dedupe (codex P1 #3194): the reservice route's
      // page-level open-callback check is advisory — two parallel commits
      // with DIFFERENT slots both pass it before either insert, and the
      // replay guard below only catches the exact same slot. Serialize per
      // customer+lane and re-check INSIDE the transaction. Taken AFTER every
      // shared rung (date → customer → tech → zone → day-cap stays the
      // global order in scheduling/occupancy.js); only reservice commits
      // take this namespace and it is the terminal lock, so no cycle with
      // the other writers is possible. Placed BEFORE the replay lookup only
      // for lock-order clarity — the replay return below still wins for an
      // exact double-submit, so retries never see this 409.
      //
      // callbackVisit.dedupeLane (default true — reservice-public's only
      // caller never sets it, so its lock + lane-dedupe stay byte-identical):
      // false opts an internal caller OUT of the reservice-LANE namespace and
      // the RESERVICE_LANES-keyed ALREADY_BOOKED check right below (inspection-
      // public.js: a Waves Assessment isn't a pest/lawn re-service lane, and
      // laneForCallbackRow's default 'pest' fallback would otherwise false-hit
      // on an unrelated open pest re-service). Such a caller owns its own
      // idempotency check before calling in.
      if (callbackVisit && callbackVisit.dedupeLane !== false) {
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['reservice-lane', `${custId}:${callbackVisit.serviceKey}`],
        );
      }
      // callbackVisit.leadDedupe (consultation page only, Codex #4737 r9 P1):
      // one lead can book through several property profiles, so its
      // dedupe is LEAD-scoped too — a lead lock taken after the per-customer
      // lane lock (same order in every commit), then the open-assessment
      // check across every profile of the lead, below.
      if (callbackVisit?.leadDedupe?.leadId) {
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['inspection-lead', String(callbackVisit.leadDedupe.leadId)],
        );
        // The caller's authority over this customer, re-checked HERE under
        // the lead lock (Codex #4737 r10 pre-push P0): a phone change or
        // relink after the caller's own locks released must not still
        // book (and hand back a reschedule bearer).
        // It also answers the lead's eligibility (r10 pre-push P1): a lead
        // converted, or given another visit, since phase 1 is refused like
        // any duplicate (ALREADY_BOOKED — the page resolves the real state).
        const { revalidate } = callbackVisit.leadDedupe;
        const verdict = typeof revalidate === 'function' ? await revalidate(trx) : 'ok';
        if (verdict === 'ineligible') {
          throw Object.assign(new Error('You already have a consultation on the books.'), {
            statusCode: 409,
            isOperational: true,
            code: 'ALREADY_BOOKED',
          });
        }
        if (verdict !== 'ok') {
          throw Object.assign(new Error('Your account details just changed — please refresh and book again.'), {
            statusCode: 409,
            isOperational: true,
            code: 'CUSTOMER_CHANGED_RETRY',
          });
        }
      }
      // callbackVisit.estimateGuard (a booking from an estimate's page:
      // commercial-first-visit.js, estimate-assessment-public.js): a per-estimate
      // lock taken after every shared rung and the lane/lead locks (only these
      // callers take the namespace, and it is the terminal lock, so no cycle),
      // then the caller's re-check on THIS transaction: 'booked' when the one
      // visit the caller allows landed since its read (the first visit), any
      // other verdict but 'ok' when the estimate no longer qualifies (no longer
      // open, signed, or clear on the call side) refuses before the insert.
      if (callbackVisit?.estimateGuard?.estimateId) {
        await trx.raw(
          'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
          ['estimate-booking-guard', String(callbackVisit.estimateGuard.estimateId)],
        );
        const { revalidate } = callbackVisit.estimateGuard;
        const verdict = typeof revalidate === 'function' ? await revalidate(trx) : 'ineligible';
        if (verdict === 'booked') {
          throw Object.assign(new Error('Your first visit is already booked.'), {
            statusCode: 409,
            isOperational: true,
            code: 'ALREADY_BOOKED',
          });
        }
        if (verdict !== 'ok') {
          throw Object.assign(new Error('This estimate just changed — please refresh the page.'), {
            statusCode: 409,
            isOperational: true,
            code: 'ESTIMATE_CHANGED',
          });
        }
      }
      // Idempotent replay: same customer, same day, same start time →
      // return the original booking instead of creating a duplicate. A
      // callback commit additionally requires the existing row to be THIS
      // callback's service (the server-pinned catalog label) — otherwise a
      // parallel commit for the OTHER lane (or a paid /book booking) at the
      // exact same start would replay as this lane's success while no such
      // callback exists; the mismatch falls through to the lane-dedupe and
      // slot-conflict checks, which answer truthfully (codex r3 P2).
      const replayQuery = trx('self_booked_appointments')
        .where({ customer_id: custId, date: slotDateStr, start_time: slot_start })
        .whereNot('status', 'cancelled');
      if (callbackVisit) replayQuery.where('service_type', resolvedServiceType);
      // A paid estimate-page booking replays only its OWN estimate's booking:
      // another signed proposal's booking for this customer at the same start
      // is not this one, and replaying it would mark this proposal won against
      // that visit and price (pre-push audit P0). Its estimate guard already
      // answers a visit linked to its own estimate as ALREADY_BOOKED, above.
      // A commitGuard caller (the new-home postcard page) replays only a LIVE visit linked to its own estimate: a
      // different service at that start, or a visit staff cancelled while its booking row stayed open, is not its booking.
      if (typeof commitGuard === 'function') {
        if (!sourceEstimateId) replayQuery.whereRaw('false');
        else {
          replayQuery.whereExists((visit) => visit.select(trx.raw('1')).from('scheduled_services')
            .whereRaw('scheduled_services.self_booking_id = self_booked_appointments.id')
            .where('scheduled_services.source_estimate_id', String(sourceEstimateId))
            .whereNotIn('scheduled_services.status', ['cancelled', 'skipped', 'rescheduled']));
        }
      }
      if (paidInternalVisit) {
        const ownEstimateId = callbackVisit.estimateGuard?.estimateId;
        if (!ownEstimateId) replayQuery.whereRaw('false');
        else {
          replayQuery.whereExists((visit) => visit.select(trx.raw('1')).from('scheduled_services')
            .whereRaw('scheduled_services.self_booking_id = self_booked_appointments.id')
            .where('scheduled_services.source_estimate_id', String(ownEstimateId)));
        }
      }
      const existing = await replayQuery.first();
      if (existing) {
        // A callback/consultation replay (round-10 P2) must also confirm the
        // VISIT it is replaying is still live — an admin can cancel the
        // linked scheduled_services row (scheduled_services.self_booking_id)
        // without touching this self_booked_appointments row's own status,
        // and replaying that as success would silently refuse a genuine
        // rebooking attempt for an assessment nobody is actually holding
        // anymore. Non-callback replays (paid /book) are unaffected — they
        // never carried this extra check before.
        const replayIsLive = !callbackVisit || Boolean(await trx('scheduled_services')
          .where({ self_booking_id: existing.id })
          // Any dead visit status, not only cancelled (skipped/rescheduled
          // rows no longer hold the booking either).
          .whereNotIn('status', ['cancelled', 'skipped', 'rescheduled'])
          .first('id'));
        if (replayIsLive) return { existing };
        // Else: the linked assessment was cancelled — fall through to a
        // normal insert instead of replaying a dead booking.
      }

      // Self-serve notice window (owner ruling 2026-09-23), replacing the old
      // same-day-only "already passed" floor: a customer can't self-book a
      // visit starting within the notice window (default 24h), whether that
      // falls later today or early tomorrow. Offer/commit parity: this is the
      // same (date, startTime) check buildBookingAvailability's addCandidate
      // runs with selfServeNotice: true. Placed AFTER the idempotent replay
      // above, under the locks: a booking that landed just outside the
      // boundary whose response was lost still replays as success when the
      // retry crosses it, and the clock is read inside the transaction.
      if (violatesSelfServeNotice({ date: slotDateStr, startTime: slot_start })) throw Object.assign(new Error('That time is too soon to book online — call (941) 297-5749 and our team can get you on the schedule.'), { statusCode: 409, isOperational: true, code: 'SELF_SERVE_NOTICE' });
      SERVICE_BOOKING_POLICY.assertSelfBookingPolicy({ callbackVisit, keys: normalizeBookingServiceKeys(serviceKey), resolvedServiceType, date: slotDateStr, startTime: slot_start, duration });

      // Last customer start 16:00 (GATE_CUSTOMER_LAST_START_16, owner ruling
      // 2026-10-09): a signed 17:00 offer from before the gate flipped is
      // refused, as the builder (customerWindowAdmits) no longer offers it.
      // AFTER the idempotent replay above, like the notice check: a 17:00
      // booking that committed before the flip still replays as success when
      // its lost response is retried. No-op while unset.
      if (pastCustomerLastStart(timeToMin(slot_start))) {
        throw Object.assign(new Error('That time isn\'t available — please pick another slot.'), {
          statusCode: 409,
          isOperational: true,
          code: 'SLOT_UNAVAILABLE',
        });
      }

      // Active outdoor rain-out weather hold (GATE_RAINOUT_BATCH_MOVER):
      // checked inside the booking transaction AFTER idempotent replay detection
      // using the verified canonical service identity so retries of an already-
      // committed booking replay cleanly while new outdoor bookings are refused.
      await assertNotSelfBookingOutdoorHeld({
        slotDateStr,
        slotStart: slot_start,
        slotEnd: endTime,
        durationMinutes: duration,
        technicianId: technician_id || null,
        callbackVisit,
        serviceKey,
        conn: trx,
      });

      if (callbackVisit && callbackVisit.dedupeLane !== false) {
        const { openCallbackExistsForLane, laneForCallbackRow } = require('../services/reservice-scheduler');
        const lane = laneForCallbackRow({ serviceKey: callbackVisit.serviceKey });
        if (await openCallbackExistsForLane(trx, custId, lane)) {
          throw Object.assign(new Error('You already have a re-service visit on the books.'), {
            statusCode: 409,
            isOperational: true,
            code: 'ALREADY_BOOKED',
          });
        }
      }
      if (callbackVisit?.leadDedupe?.leadId) {
        const { openCallbackExistsForLane, laneForCallbackRow } = require('../services/reservice-scheduler');
        const lane = laneForCallbackRow({ serviceKey: callbackVisit.serviceKey });
        // The profile set is read HERE, inside the lead lock (Codex #4737 r9
        // pre-push P1) — a caller-captured list could miss a profile another
        // commit created and booked in between.
        const profileIds = await callbackVisit.leadDedupe.resolveCustomerIds(trx);
        for (const profileId of profileIds) {
          if (String(profileId) === String(custId)) continue;
          if (await openCallbackExistsForLane(trx, profileId, lane)) {
            throw Object.assign(new Error('You already have a consultation on the books.'), {
              statusCode: 409,
              isOperational: true,
              code: 'ALREADY_BOOKED',
            });
          }
        }
      }

      const expectedCommitMinutes = await bookingExpectedMinutes(trx, serviceKey, duration, callbackExpectedIdentity);
      await maybeApplyBookingMakeRoom(trx, {
        allowMakeRoom: allowMakeRoomCommit,
        slotDateStr,
        slotStart: slot_start,
        techId: technician_id,
        duration,
        bookingLat,
        bookingLng,
        resolvedServiceType,
        serviceKey,
        zoneSlug,
        config,
        expectedMinutes: expectedCommitMinutes,
      });

      // GATE_PICKER_ROUTE_OFFERS (the re-service page): this technician's own booked stops the clock-only probes below
      // leave out, because the whole route was just driven with the new visit in it, under the same locks.
      const pickerRoute = require('../services/scheduling/picker-route-offers');
      const routeProof = await pickerRoute.provePickerHour(trx, {
        asked: callbackVisit?.routeOffers, visit: { service_type: resolvedServiceType, is_callback: true },
        date: slotDateStr, windowStart: slot_start, windowEnd: endTime, techId: technician_id, pin: () => ({ lat: bookingLat, lng: bookingLng }),
      });

      // Re-verify the slot is still available (race condition guard).
      // Tech bookings conflict against the tech's route; no-tech bookings
      // conflict against other unassigned jobs in the same zone (the
      // capacity model the availability engine offers slots from).
      // Expired estimate-slot holds don't count (same predicate as
      // slot-reservation.js).
      const zoneCities = zone?.cities || [];
      const conflictQuery = require('../services/visit-hold').excludeHeld(trx('scheduled_services')
        .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
        .where('scheduled_services.scheduled_date', slotDateStr)
        .whereNotIn('scheduled_services.id', routeProof.ids)
        .whereNotIn('scheduled_services.status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
        .where(bookedVisitOrLiveHold)
        // COALESCE the nullable window_end (admin edits can leave a start
        // with no end) — same predicate as slot-reservation/rebooker.
        .whereRaw(
          "scheduled_services.window_start < ?::time AND COALESCE(scheduled_services.window_end, scheduled_services.window_start + ((COALESCE(NULLIF(scheduled_services.estimated_duration_minutes, 0), 60)::text || ' minutes')::interval)) > ?::time",
          [endTime, slot_start],
        );
      // One capacity predicate for both branches: the tech's own route,
      // PLUS all zone jobs (assigned or not — availability builds slots
      // from the whole zone, so an unassigned zone booking occupies the
      // slot even for a tech-backed confirm), PLUS live estimate-slot
      // holds (customer_id NULL, no zone — a 15-minute county-wide hold
      // briefly blocking a slot beats double-booking over it).
      conflictQuery.where((q) => {
        if (technician_id) q.orWhere('scheduled_services.technician_id', technician_id);
        if (zoneSlug) q.orWhere('scheduled_services.zone', zoneSlug);
        if (zoneCities.length) {
          // Case-insensitive: customer city casing is free-text — an
          // exact-case IN silently drops zone conflicts (the estimate
          // generator lowercases both sides; match it).
          const lowered = zoneCities.map((city) => String(city || '').toLowerCase());
          q.orWhereRaw(
            `LOWER(customers.city) IN (${lowered.map(() => '?').join(', ')})`,
            lowered,
          );
        }
        q.orWhere((hold) => {
          hold.whereNull('scheduled_services.customer_id')
            .whereRaw('scheduled_services.reservation_expires_at > NOW()');
        });
      });
      // Second technician (GATE_MULTI_TECH_CONFIRM, dark; hour mode or capacity
      // mode alike): the legs above are OR'd and tech-blind past the tech's own route — a
      // zone/city leg matches ANOTHER technician's overlapping row, and a
      // hold leg matches a hold stamped for another technician — even though
      // the offer (buildBookingAvailability's occupancy mirror) only counts
      // rows that are unassigned or on the slot's own technician. AND the
      // same predicate onto the whole probe so a slot offered on technician
      // B's day is not refused for technician A's stop. Unassigned rows still
      // block everyone. Off (or no technician): untouched.
      if (technician_id && multiTechConfirmLive()) {
        conflictQuery.where((q) => {
          q.whereNull('scheduled_services.technician_id')
            .orWhere('scheduled_services.technician_id', technician_id);
        });
      }
      const conflict = await conflictQuery.first('scheduled_services.id');
      if (conflict) {
        throw slotJustTaken();
      }

      // commitGuard (internal caller only: services/mail/home-book.js, the new-home postcard page): the caller's own
      // re-check on THIS transaction, after the replay and the conflict checks and before the visit is inserted, of what
      // it decided before it started (its gate, the prospect row it share-locks until commit, the price). A false verdict
      // refuses the booking. It is a function, so a request body (JSON) can never carry one.
      // It is given what this booking is about to stamp (the visit price and the follow-up price the pay-at-visit block
      // resolved, the payment preference, the estimate the visit links to, the resolved customer), so the caller can check
      // the price that will actually be billed, not only the draft it was read from.
      if (typeof commitGuard === 'function'
        && !(await commitGuard(trx, { custId, visitPrice, followUpVisitPrice, paymentPref, sourceEstimateId }))) {
        throw Object.assign(new Error('This offer just changed. Please reload the page.'), {
          statusCode: 409,
          isOperational: true,
          code: 'COMMIT_GUARD_REFUSED',
        });
      }

      // callbackVisit.slotGuard (the lead assessment link, owner rule B per truck): under the date lock taken first,
      // after the idempotent replay, the caller re-checks its slot on THIS transaction with the zone this booking
      // stamps on its visit (`zone`, from callbackVisit.zoneAddress). Two commits that rebuilt the same new far-south
      // day before either inserted would otherwise send a second truck south (zone-day-funnel.js truckMayTakeDate).
      if (typeof callbackVisit?.slotGuard === 'function' && !(await callbackVisit.slotGuard(trx, { zone }))) {
        throw slotJustTaken();
      }

      // Tech-blind occupancy backstop (ORDERING CONTRACT: every rung-1
      // holder runs the global predicate under the date lock before
      // committing). The conflictQuery above stays as this path's fast
      // path — tech route + zone pool + live holds, answering with this
      // route's SLOT_TAKEN shape — but its capacity legs are NARROW: an
      // overlapping visit assigned to a different tech outside this zone,
      // or an unassigned row whose customer city isn't in the zone list,
      // matches none of them, and with ONE field tech any time overlap is
      // a real clash. The date lock alone can't close that — it only
      // serializes writers; a narrow predicate stays narrow under any
      // lock. No exclusions: this path moves no existing row (the
      // double-submit replay returned above before any conflict check).
      // GATE_BOOK_ARRIVAL_GRACE (owner-approved 2026-09-29) — how the probe
      // below meets a graced offer: a strict travel-gap clash is tolerated ONLY
      // when the offer was graced (offerGrace > 0), a prepared capacity proof
      // exists to judge it (verifyArrivalCapacity below enforces the offer's
      // grace bound on the simulation's own arrival delay), and EVERY clash is
      // a previous-side buffer against an assigned committed stop — exactly
      // the clashes the offer mirror (book-arrival-grace.js bookGapAdmits)
      // waived. A real overlap, a hold, an interview, an unassigned stop or
      // the NEXT stop's buffer still refuse.
      const globalClash = await findConflictingVisits({
        db: trx,
        includeInterviews: true,
        date: slotDateStr,
        windowStart: slot_start,
        windowEnd: endTime,
        technicianId: technician_id || null, // tech-aware scope, gate-dark (occupancy.js header)
        excludeServiceIds: routeProof.ids,
        // Travel gap (GATE_SLOT_TRAVEL_GAP): the booking's own pin, resolved
        // for the offer location key above; NaN → null → buffer-only.
        travel: {
          lat: bookingLat,
          lng: bookingLng,
          // Same credit buildBookingAvailability offered this window under.
          // expectedIdentity: consultation page only (#4737 r1 P2).
          expectedMinutes: await bookingExpectedMinutes(trx, serviceKey, duration, callbackVisit?.expectedIdentity || null),
          allowArrivalGrace: true,
          serviceType: resolvedServiceType,
          isCallback: Boolean(callbackVisit),
        },
      });
      // GATE_BOOK_ARRIVAL_GRACE: waive ONLY the graced offer's previous-side
      // buffer clashes (see offerGrace above and book-arrival-grace.js).
      if (globalClash.length && !(preparedCapacity && offerGrace > 0
        && bookClashesWaivable(globalClash, {
          technicianId: technician_id, grace: offerGrace, candidateStartMin: timeToMin(slot_start),
        }))) {
        throw slotJustTaken();
      }

      // Verify the traffic-aware prepared proof under the existing tech-day
      // lock. A changed route fingerprint or infeasible live fit refuses the
      // slot; a verified corrected order is persisted after insertion.
      const capacityServiceTypes = callbackVisit
        ? [resolvedServiceType]
        : normalizeBookingServiceKeys(serviceKey).map(key => BOOKING_FUNNEL_SERVICE_LABELS[key]);
      const capacityCommitFit = preparedCapacity
        ? await require('../services/scheduling/arrival-route').verifyArrivalCapacity(preparedCapacity, {
          conn: trx,
          windowStart: slot_start,
          windowEnd: endTime,
          durationMinutes: duration,
          serviceTypes: capacityServiceTypes,
          // The offer's own grace (GATE_BOOK_ARRIVAL_GRACE, owner-approved
          // 2026-09-29; undefined = no bound beyond the 120-minute arrival
          // promise, the pre-existing behavior). The strict pre-verify travel
          // probe above now waives exactly the previous-side buffer clashes
          // the graced offer waived, so a grace-kept slot reaches this check
          // and is accepted only while its certified delay stays within the
          // same grace the offer screened for.
          arrivalGraceMinutes: offerGrace > 0 ? offerGrace : undefined,
        })
        : null;

      const [bookingRow] = await trx('self_booked_appointments').insert({
        customer_id: custId,
        estimate_id: estimate_id || null,
        technician_id: technician_id || null,
        service_zone_id: zone?.id || null,
        date: slotDateStr,
        start_time: slot_start,
        end_time: endTime,
        duration_minutes: duration,
        customer_notes: customer_notes || null,
        confirmation_code: confCode,
        source: source || 'direct',
        referrer_url: referrer_url || null,
        // Full client attribution capture (UTMs + click ids + referrer/landing)
        // for EVERY booking — raw record; classification happens at read time
        // (attributeSelfBooking below only persisted the paid-click slice).
        attribution: (attribution && typeof attribution === 'object')
          ? JSON.stringify(attributionWithSourceEvidence(attribution)) : null,
        service_type: resolvedServiceType,
      }).returning('*');

      const hasGenerationColumn = await trx.schema.hasColumn('scheduled_services', 'source_estimate_generation');
      const hasReconciledColumn = await trx.schema.hasColumn('scheduled_services', 'wizard_recovery_reconciled_at');
      // callbackVisit.customerRequest (reservice-public.js only, migration
      // 20260927100000) — hasColumn-guarded so a deploy that runs before the
      // migration can't break booking.
      const hasCustomerRequestColumn = callbackVisit?.customerRequest
        ? await trx.schema.hasColumn('scheduled_services', 'customer_request')
        : false;
      // Duplicate-kept decided HERE, atomically with the visit (owner
      // ruling 2026-08-27; pre-push P0): the post-commit seeding used to
      // be the only place this was decided, so a worker death between the
      // commit and the seeding left a deliberately kept one-off unmarked
      // and the (now pest-covering) stranded sweep would strip it. Customer
      // row FOR UPDATE first (re-lock no-op if already held) keeps the
      // customer → series-advisory order the converter and activation use.
      if (shouldSeedQuarterlyPestFollowUps && !callbackVisit && hasReconciledColumn) {
        await trx('customers').where({ id: custId }).forUpdate().first('id');
        const compositePestAtBooking = signedKeyComponents.length > 1 && signedKeyComponents.includes('pest_control');
        const { matches: keptMatches, guardError: keptGuardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
          customerId: custId,
          serviceId: null,
          serviceType: compositePestAtBooking ? 'Pest Control' : resolvedServiceType,
        });
        if (keptGuardError) logger.warn(`[booking:confirm] in-booking duplicate-series guard failed (post-commit guard decides): ${keptGuardError.message}`);
        if (keptMatches.length > 0) pestDuplicateKeptAtBooking = keptMatches[0];
      }
      // Re-asserted FOR SHARE on the writing trx (the pre-transaction check
      // above is the fast path): an offboarding cannot commit in between. A
      // miss here is a "pick another slot" outcome, so it rides the SLOT_TAKEN
      // recovery below (just-created profile rolled back, generic message).
      try {
        // `hours` (GATE_TECH_SHIFT_HOURS): the visit's own block against the technician's shift, the rule
        // the offer was held to (buildBookingAvailability addCandidate).
        await assertAssignableTechnician(technician_id || null, { conn: trx, date: String(slotDateStr).slice(0, 10), workDays: true,
          hours: { startMin: endMin - duration, endMin } });
      } catch (eligErr) {
        if (eligErr.code !== 'TECH_NOT_ASSIGNABLE') throw eligErr;
        const err = new Error('That time slot is no longer available. Please pick another.');
        err.code = 'SLOT_TAKEN';
        throw err;
      }
      const selfBookingPropertyAnchor = await selfBookingPropertyId(trx, {
        customerId: custId, sourceEstimateId, stamp: bookingLocationStamp,
      });
      const selfBookingCatalogLink = await SERVICE_BOOKING_POLICY.resolveSelfBookingCatalogLink(trx, { callbackVisit, serviceKey, catalogKeys: BOOKING_FUNNEL_SERVICE_CATALOG_KEYS, customerId: custId, propertyId: selfBookingPropertyAnchor, sourceEstimateId, quoteId: sourceEstimateId || estimate?.id, address: bookingLocationStamp?.service_address_line1 || new_customer?.address_line1 || '', addressStamp: bookingLocationStamp, phone: new_customer?.phone || '', date: slotDateStr });
      const [scheduledRow] = await trx('scheduled_services').insert({
        ...selfBookingCatalogLink,
        // A geocoded fallback has no customer pin to inherit. Persist the
        // exact checked pair and its address on THIS visit, not the profile.
        ...(bookingLocationStamp || {}),
        ...(pestDuplicateKeptAtBooking ? { wizard_recovery_reconciled_at: trx.fn.now() } : {}),
        ...(hasGenerationColumn && paymentPref === 'pay_at_visit' && sourceEstimateGeneration
          ? { source_estimate_generation: sourceEstimateGeneration }
          : {}),
        customer_id: custId,
        ...(selfBookingPropertyAnchor ? { property_id: selfBookingPropertyAnchor } : {}),
        technician_id: technician_id || null,
        scheduled_date: slotDateStr,
        window_start: slot_start,
        window_end: endTime,
        service_type: resolvedServiceType,
        // Accept-retry correlation — validated above (uuid shape + estimate
        // exists; the column FKs estimates). Null on every non-estimate /book.
        source_estimate_id: sourceEstimateId,
        status: 'confirmed',
        customer_confirmed: true,
        confirmed_at: new Date(),
        notes: [
          customer_notes ? `Self-booked. Notes: ${customer_notes}` : 'Self-booked via portal',
          // Dispatch/tech surfaces render the address from the customer row,
          // which has no unit on no-backfill paths — the note is the carrier.
          visitUnit ? `Unit: ${visitUnit}` : null,
        ].filter(Boolean).join(' — '),
        source: source || 'self_booked',
        self_booking_id: bookingRow.id,
        estimated_duration_minutes: duration,
        zone: zone?.zone_name?.split('/')[0]?.trim()?.toLowerCase() || null,
        // Pay-per-application (gated): price the visit and mark the billing
        // preference. Null when the gate is off or no price resolved →
        // unchanged, price-less behavior. Inherited by seeded recurring
        // follow-ups (recurring-appointment-seeder).
        estimated_price: visitPrice,
        payment_method_preference: paymentPref,
        // Self-booked customers have no WaveGuard tier, so completion auto-invoice
        // (shouldAutoInvoiceCompletion) would skip them even with a price. Set the
        // flag so the visit invoices on completion; the AMOUNT still comes from
        // estimated_price (projectCompletionInvoiceAmount returns it first).
        create_invoice_on_complete: paymentPref === 'pay_at_visit',
        // Free re-service callback (internal callers only — see callbackVisit
        // in the payload contract): the persisted is_callback flag is what
        // drives callback reporting AND the completion path's monthly-dues
        // invoice suppression (same server-side derivation admin-schedule
        // performs from the catalog row); service_id keys completion-profile
        // resolution to the re-service catalog row.
        //
        // callbackVisit.isCallback (default true — reservice-public never
        // sets it): false for an internal caller whose visit is NOT a re-
        // service warranty callback (inspection-public.js's Waves Assessment)
        // — is_callback also drives dispatch/reporting's "callback" badge and
        // billing-lane's re-service completion posture, both wrong for an
        // assessment. service_id still links the catalog row either way
        // (completion-profile resolution + isAssessmentServiceRow also match
        // on it), and no-invoice-on-complete is correct for both: neither
        // visit ever bills. The one billed internal visit (paidInternalVisit,
        // a commercial first visit) carries its per-visit price and invoices
        // on completion like a priced /book visit.
        ...(callbackVisit ? {
          is_callback: callbackVisit.isCallback !== false,
          service_id: callbackVisit.serviceId || null,
          create_invoice_on_complete: !!paidInternalVisit,
          ...(paidInternalVisit ? { estimated_price: paidInternalVisit.estimatedPrice } : {}),
        } : {}),
        // Clean re-service request storage (customer_request/_source/_pests,
        // migration 20260927100000) — internal callers only (reservice-public
        // customerRequest); hasColumn-guarded like hasGenerationColumn above.
        ...(callbackVisit?.customerRequest && hasCustomerRequestColumn ? {
          customer_request: callbackVisit.customerRequest.text || null,
          customer_request_source: callbackVisit.customerRequest.source || null,
          customer_request_pests: callbackVisit.customerRequest.pests
            ? JSON.stringify(callbackVisit.customerRequest.pests)
            : null,
        } : {}),
      }).returning('*');
      if (pestDuplicateKeptAtBooking) {
        await trx('scheduled_services')
          .where({ id: scheduledRow.id })
          .update({ notes: trx.raw("COALESCE(notes, '') || ' — booked beside an existing pest plan; kept as a one-off visit (no second series seeded)'") });
      }
      // Apply the certified order only after the candidate has a stored id.
      if (capacityCommitFit) {
        const { persistArrivalOrder } = require('../services/scheduling/arrival-route');
        await persistArrivalOrder(trx, capacityCommitFit, scheduledRow.id);
      } else {
        // Capacity did not number this visit
        // (capacity mode is off), so the dispatcher's placement does, in this
        // same transaction. The primary visit only: package visit 2 is placed
        // by package-followup-booking. Nothing below changes this row's date,
        // window or technician. Arrival routing off: touches nothing. Never throws.
        await require('../services/scheduling/staff-save-route-check').placeBookingSavedVisit(trx, {
          serviceId: scheduledRow.id, source: bookingPlacementSource(callbackVisit),
        });
        await pickerRoute.keepProvenOrder(trx, routeProof, scheduledRow.id);
      }
      // Two-treatment package (cockroach / flea / bed bug): visit 2 books with
      // visit 1 when the row carries the catalog identity (internal callers'
      // service_id; a label-only self-book names no catalog service and is
      // left alone) — gate-dark, savepoint-isolated
      // (package-followup-booking.js).
      await require('../services/package-followup-booking').ensurePackageFollowUpVisit({ trx, primary: await require('../services/corrects-visit').linkIfReservice(trx, scheduledRow) });

      // Mark abandoned-booking recovery intents converted ATOMICALLY with the
      // booking (same transaction), so converted_at is visible the instant the
      // booking commits. A post-commit update would leave a window where the
      // recovery cron — having SELECTed the intent before commit — could still
      // win the claim and text "your spot isn't reserved yet" to someone who
      // just booked. A $0 re-service callback must NOT convert intents: an
      // open paid /book drop-off was not completed by this free visit, and
      // stamping converted_booking_id here would suppress its recovery and
      // corrupt the conversion record (codex #3194 r2 P2).
      const bookedTen = String(customer.phone || '').replace(/\D/g, '').slice(-10);
      if (!callbackVisit && bookedTen.length === 10) {
        await trx('booking_intents')
          .whereNull('converted_at')
          .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [bookedTen])
          .update({ converted_at: trx.fn.now(), converted_booking_id: bookingRow.id, updated_at: trx.fn.now() });
      }

      // Inspection credit: mark the qualifying booking INSIDE this
      // transaction (Codex #3178 P1). A post-commit marker can be lost to a
      // crash between commit and write, leaving a real booking the sweep
      // can never recover; committed with the booking, the hourly sweep
      // turns it into credit. Dark behind GATE_INSPECTION_CREDIT.
      await require('../services/inspection-credit').markBookingForInspectionCredit(trx, {
        customerId: custId,
        scheduledServiceId: scheduledRow.id,
        source: 'self_book',
      });

      // Winback/conversion promotion — the canonical booking-promotion
      // helper, same as the admin and call paths (codex #3282 r1 P2 + audit
      // P1): a former customer (churned/past_customer/dormant) or a
      // stage-stranded lead who self-books is a live customer again, and the
      // promotion must be ATOMIC with the booking (a post-commit write can
      // be lost to a crash, stranding a live booking on an archived row).
      // Nested transaction = savepoint: a promotion failure rolls back to it
      // and the booking still commits — stage bookkeeping must never fail a
      // customer's booking (the helper has no internal containment by
      // design; callers own it). NOT for callbackVisit (codex #3282 r3 P2):
      // a free warranty/re-treatment callback via /reservice/:token is not a
      // new sale — promoting would flip an archived row to won and erase
      // preserved churn history, same reason the call-booking path skips
      // conversion for covered re-services.
      if (!callbackVisit) {
        try {
          await trx.transaction(async (inner) => {
            await promoteCustomerOnBooking(inner, custId, { serviceType: resolvedServiceType });
          });
        } catch (e) {
        // Durable repair marker, committed WITH the booking (codex #3282 r3
        // P1: a swallowed savepoint failure would otherwise strand a live
        // booking on an archived row with nothing to heal it): ring the
        // admin bell in this same transaction — the existing stamp-and-
        // notify mechanism — so the inconsistency surfaces even if the
        // client never retries. Rolling the booking back instead was
        // rejected: stage bookkeeping must never cost a customer a booking.
        logger.warn(`[booking:confirm] customer promotion failed (non-blocking) for customer=${custId}: ${e.message}`);
        // Through NotificationService, not a raw insert (codex #3282 r2 P1):
        // the central path owns internal-test-account suppression and the
        // bell policy; `connection: trx` keeps the marker in this booking's
        // transaction. The service contains its own failures (logs + null),
        // so a marker miss can still never fail the booking.
        await require('../services/notification-service').notifyAdmin(
          'customer_promotion_review',
          'Self-booking committed without customer promotion',
          'A booking was confirmed but the customer row could not be promoted to a live stage (it may still show churned/past customer/lead). Open the customer and set the stage manually.',
          {
            icon: '\u{1F514}',
            link: `/admin/customers?customerId=${custId}`,
            bell: true,
            metadata: { customerId: custId, scheduledServiceId: scheduledRow.id, error: String(e.message || e).slice(0, 200) },
            connection: trx,
          },
        );
        }
      }

      return { booking: bookingRow, serviceRow: scheduledRow };
      });
    } catch (txErr) {
      // Expected race outcome — answer directly rather than throwing into
      // the global error middleware, which logs req.body (new_customer
      // phone/email/address would land in the logs). A SLOT_TAKEN outcome is a
      // "pick another slot" answer and must roll back a just-created profile
      // so the retry doesn't strand on the phone-already-on-file 409.
      // SELF_SERVE_NOTICE rides it too (Codex r1 P1): the offered slot
      // crossed the notice boundary while this request waited — another
      // "pick another slot" outcome that must not strand a just-created
      // profile.
      // CUSTOMER_CHANGED_RETRY too (Codex #4737 r9 P2) — the same race seen
      // through the comms fingerprint (an address TEXT edit), checked first.
      // LOCATION_CHANGED_RETRY rides it too (Codex #4737 r8 P2): the
      // customer's stored pin moved under the fence (callbackVisit's
      // expectedLocation check above) — a "pick a time again at the
      // customer's CURRENT address" outcome the consultation page's
      // sendBookingFailure answers the same way it answers a slot race
      // (409, refreshed availability), never the global error handler.
      if (txErr.code === 'SLOT_TAKEN' || txErr.code === 'ALREADY_BOOKED' || txErr.code === 'SLOT_UNAVAILABLE' || txErr.code === 'LOCATION_CHANGED_RETRY' || txErr.code === 'CUSTOMER_CHANGED_RETRY' || isSelfBookingRetryableTxError(txErr.code)) {
        if (txErr.code === 'ESTABLISHED_CUSTOMER_SIGN_IN') {
          // No message may follow this refusal: retire the recovery intent the
          // wizard's capture-intent staged for this contact.
          await suppressRecoveryIntents(db, { pricingEstimateId: pricing_estimate_id }).catch((supErr) => {
            logger.warn(`[booking:confirm] recovery-intent suppression failed: ${supErr.code || supErr.name || 'error'}`);
          });
        }
        // Undo a profile this request just created: leaving it would make
        // the customer's retry with a different slot hit the
        // phone-already-on-file 409 and strand them entirely. The row is
        // seconds old with no children beyond its prefs row.
        // (ALREADY_BOOKED can only fire for callbackVisit callers, whose
        // identity is token-resolved — createdCustomerId is always null
        // there; the rollback is harmlessly idle.)
        if (createdCustomerId) {
          await db('notification_prefs').where({ customer_id: createdCustomerId }).del().catch(() => {});
          await db('property_preferences').where({ customer_id: createdCustomerId }).del().catch(() => {});
          await db('customers').where({ id: createdCustomerId }).del().catch((delErr) => {
            logger.warn(`[booking:confirm] Could not roll back just-created customer ${createdCustomerId}: ${delErr.message}`);
          });
          if (createdAccountId) {
            // Only while nothing else references the account (the profile
            // above was its sole child).
            const stillReferenced = await db('customers').where({ account_id: createdAccountId }).first('id').catch(() => ({ id: 'unknown' }));
            if (!stillReferenced) {
              await db('customer_accounts').where({ id: createdAccountId }).del().catch((delErr) => {
                logger.warn(`[booking:confirm] Could not roll back just-created account: ${delErr.code || delErr.name || 'error'}`);
              });
            }
          }
        }
        // code rides along so the reservice route can distinguish the lane
        // dedupe from a slot race; /confirm's response shape is unchanged
        // (it reads only error + customersOnly fields).
        return { ok: false, status: 409, error: txErr.message,
          code: txErr.code === 'SLOT_UNAVAILABLE' ? 'SLOT_TAKEN' : (txErr.code || null) };
      }
      throw txErr;
    }

    // Tech-facing notice (tech-visit-notifications.js): a self-booking that
    // landed on a tech's route is a "new visit" to them. Post-commit,
    // gate-dark, never awaited; a double-submit replay returns { existing }
    // with no serviceRow and sends nothing.
    if (txResult?.serviceRow?.technician_id) {
      const row = txResult.serviceRow;
      void require('../services/tech-visit-notifications').notifyTechVisitChange({
        visitId: row.id, kind: 'assigned', technicianId: row.technician_id, actorId: 'customer_self_serve',
        snapshot: { date: row.scheduled_date, windowStart: row.window_start, windowEnd: row.window_end },
      });
    }

    // Service-line map shadow (GATE_SERVICE_LINE_MAP=shadow): log the technician the
    // map would pick beside the one saved. Post-commit, never awaited, never throws;
    // gate off = returns at once. A double-submit replay has no serviceRow: no row.
    if (txResult?.serviceRow) {
      invalidateEstimateSlotCaches();
      const row = txResult.serviceRow;
      void require('../services/scheduling/line-technician').recordLinePickShadow({
        source: 'book', scheduledServiceId: row.id, customerId: row.customer_id, date: row.scheduled_date,
        windowStart: row.window_start, windowEnd: row.window_end, serviceId: row.service_id, serviceKey: serviceKey || null,
        serviceType: row.service_type, durationMinutes: row.estimated_duration_minutes, actualTechnicianId: row.technician_id,
        // The lead a Waves Assessment was booked for (the lead link's own lead, the estimate's linked lead).
        leadId: callbackVisit?.lineLeadId || null,
      });
    }

    // New bookings mark their recovery intents converted INSIDE the transaction
    // above (atomic, race-free). This post-commit helper now only covers the
    // double-submit REPLAY path — the existing booking committed in an earlier
    // request, so a best-effort re-mark here closes out any intent captured since.
    const markBookingIntentsConverted = async (bookingId) => {
      try {
        // Same callbackVisit carve-out as the in-transaction mark above — a
        // replayed free re-service must not convert a paid /book drop-off.
        if (callbackVisit) return;
        const ten = String(customer.phone || '').replace(/\D/g, '').slice(-10);
        if (ten.length !== 10) return;
        await db('booking_intents')
          .whereNull('converted_at')
          .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten])
          .update({ converted_at: db.fn.now(), converted_booking_id: bookingId, updated_at: db.fn.now() });
      } catch (err) {
        logger.warn(`[booking:confirm] booking-intent conversion mark failed for customer=${custId}: ${err.message}`);
      }
    };

    // WaveGuard setup fee (frozen wizard disclosure) - shared stamp helper.
    // Runs under a SAVEPOINT with FOR UPDATE re-reads (draft shape,
    // ownership, frozen amount, membership, account-wide queued claim) so
    // the amount stamped is the fee the committed draft actually discloses.
    // Called (a) inside the quarterly-pest seeding transaction - stamp and
    // series commit together or not at all - and (b) in its own transaction
    // for solo non-pest recurring wizard bookings (e.g. mosquito), which
    // have no pest seeding to ride (Codex #3489 follow-up: the disclosed
    // mosquito fee was never assessed).
    const { verifyEstimateHandoffToken: verifyFeeHandoffToken } = require('../utils/estimate-handoff-token');
    const setupFeeHandoffEligible = !!pricing_estimate_id
      && verifyFeeHandoffToken(pricing_estimate_id, estimate_token);
    const stampDisclosedSetupFee = async (outerTrx, {
      allowStamp = true,
      stampServiceRow = null,
      ownershipSnapshot = null,
    } = {}) => {
            await outerTrx.transaction(async (sp) => {
                const snapshot = ownershipSnapshot
                  || (await loadEstimateOwnershipSnapshots(sp, [pricing_estimate_id]))[0];
                const ownershipCustomerIds = estimateOwnershipCustomerIds(snapshot, custId);
                for (const id of ownershipCustomerIds) await lockCustomerComms(sp, id);
                // Lock account membership before the draft. A merge changes
                // these rows before it repoints estimates; waiting here and
                // then comparing the locked current rows prevents a stale
                // sibling relationship from stamping or archiving a draft.
                const lockedOwnershipCustomers = await lockCustomerAccountRows(
                  sp,
                  ownershipCustomerIds,
                  { forUpdate: true, columns: ['*'] },
                );
                const freshPricingEst = await validateEstimateOwnershipUnderLock(
                  sp,
                  snapshot,
                  custId,
                  { forUpdate: true, columns: ['*'], lockedCustomers: lockedOwnershipCustomers },
                );
                const { wizardDraftSelfServeBookable } = require('../services/booking-pay-at-visit');
                if (!freshPricingEst || !wizardDraftSelfServeBookable(freshPricingEst)) return;
                // Ownership: a mirrored draft carries this customer's id; a
                // draft whose best-effort customer upsert failed carries
                // NULL — the verified handoff token plus a fresh contact
                // match (same last-10-phone / email rule as the
                // source_estimate_id gate above) proves it is still this
                // booker's own quote, so the DISCLOSED fee stays billable
                // (Codex #3489: null !== custId silently dropped the
                // stamp). A draft linked to a DIFFERENT customer never
                // stamps.
                if (!freshPricingEst.customer_id) {
                  const last10 = (v) => {
                    const digits = String(v || '').replace(/\D/g, '');
                    return digits.length >= 10 ? digits.slice(-10) : '';
                  };
                  const bookerRow = lockedOwnershipCustomers
                    .find(row => String(row.id) === String(custId));
                  const estPhone10 = last10(freshPricingEst.customer_phone);
                  const estEmail = String(freshPricingEst.customer_email || '').trim().toLowerCase();
                  const contactMatches = estPhone10
                    ? last10(bookerRow?.phone) === estPhone10
                    : (!!estEmail && String(bookerRow?.email || '').trim().toLowerCase() === estEmail);
                  if (!contactMatches) return;
                }
                const estData = typeof freshPricingEst.estimate_data === 'string'
                  ? JSON.parse(freshPricingEst.estimate_data)
                  : (freshPricingEst.estimate_data || {});
                const frozenFee = Number(estData?.setupFeeQuote?.amount);
                if (!(Number.isFinite(frozenFee) && frozenFee > 0)) {
                  // A ZERO/ABSENT setup on a rodent draft is a WAIVER that
                  // can lapse (codex #3591 r80 P1): the quote waived the
                  // $99 on another qualifying family — if that family was
                  // cancelled before this self-booking, the series would
                  // commit with no fee, permanently. Re-derive under the
                  // customer lock; families quoted ON THIS DRAFT still
                  // waive (the owner rule counts estimate + account). A
                  // claim already queued for this draft is not
                  // family-based and stays honored.
                  const draftLineServices = (estData?.engineResult?.lineItems || [])
                    .map((l) => String(l?.service || '').toLowerCase());
                  const rodentDraft = draftLineServices.includes('rodent_bait')
                    || estData?.setupFeeQuote?.kind === 'rodent_bait_setup';
                  if (!rodentDraft) return;
                  // A PRE-REALIGNMENT draft is not a lapsed waiver (codex
                  // #3591 r85 P1): the old engine emitted rodent_bait with
                  // no setup decision at all, so a legacy draft booked
                  // after deployment would page staff to add a fee the
                  // in-flight quote never disclosed. Only a NEW-model
                  // draft can lapse — an explicit persisted rodent
                  // decision, or a rodent line carrying the realignment
                  // markers (perApplicationBilled/stations — the same
                  // evidence estimate-public's legacy replay pin reads).
                  const newModelRodentDraft = estData?.setupFeeQuote?.kind === 'rodent_bait_setup'
                    || (estData?.engineResult?.lineItems || []).some((l) => String(l?.service || '').toLowerCase() === 'rodent_bait'
                      && (l?.perApplicationBilled === true || Number(l?.stations) > 0));
                  if (!newModelRodentDraft) return;
                  if (estData?.setupFeeQuote?.kind === 'rodent_bait_setup'
                    && estData?.setupFeeQuote?.waived === 'fee_already_queued') return;
                  // An operator-DISABLED fee is not a lapsed waiver (codex
                  // #3591 r81 P1): rodent_setup_fee.value 0 makes the
                  // engine emit no setup line for anyone — nothing is owed
                  // now, so nothing pages. Same live constant the direct
                  // resolver bills from (DB-authoritative via db-bridge).
                  const { RODENT } = require('../services/pricing-engine/constants');
                  if (!(Number(RODENT.baitSetupFee) > 0)) return;
                  // The alerts name the LIVE configured amount (codex
                  // #3591 r85 P2): a supported nonzero edit (e.g. $79.50)
                  // must not have staff adding a hardcoded $99.
                  const configuredSetupFee = `$${(Math.round(Number(RODENT.baitSetupFee) * 100) / 100).toFixed(2).replace(/\.00$/, '')}`;
                  const DRAFT_WAIVING_FAMILIES = ['pest_control', 'lawn_care', 'tree_shrub', 'mosquito', 'termite_bait'];
                  if (draftLineServices.some((svc) => DRAFT_WAIVING_FAMILIES.includes(svc))) return;
                  const { loadExistingQualifyingServiceKeys } = require('../services/waveguard-existing-services');
                  const liveFamilies = (await loadExistingQualifyingServiceKeys(sp, custId, { strict: true, planGate: false }) || [])
                    .filter((key) => key !== 'rodent_bait');
                  if (liveFamilies.length > 0) return;
                  // LAPSED. The booking route keeps the booked visit through
                  // stamp errors by design (the seeding catch logs and the
                  // visit stays), and the $99 was never disclosed to this
                  // customer, so neither refusing nor silently stamping is
                  // available — this is the exception lane: page the office
                  // to re-quote or bill the setup deliberately.
                  logger.error(`[booking:confirm] FIX: rodent quote ${freshPricingEst.id} waived the bait-station setup on a family that has since lapsed — booking ${custId} commits without the ${configuredSetupFee}; office must re-quote or bill it`);
                  // notifyAdmin swallows insert errors and resolves null
                  // (codex #3591 r81 P1) — this page is the only recovery
                  // for the underbilling, so retry once and log loudly on
                  // a double failure (same convention as the accept-path
                  // notify retries; the FIX log above stays the Sentry
                  // trail either way).
                  const pageLapsedWaiver = () => require('../services/notification-service').notifyAdmin(
                    'billing',
                    'Rodent booking: setup waiver lapsed before self-booking',
                    `A self-booked rodent bait quote had its ${configuredSetupFee} setup waived by another service that is no longer active. The booking stands without the fee — re-quote or add the setup deliberately.`,
                    { link: `/admin/customers?customerId=${custId}`, metadata: { customerId: custId, estimateId: freshPricingEst.id } },
                  ).catch(() => null);
                  if (!(await pageLapsedWaiver()) && !(await pageLapsedWaiver())) {
                    logger.error(`[booking:confirm] FIX: lapsed-waiver alert could NOT be persisted for booking ${custId} / quote ${freshPricingEst.id} — the ${configuredSetupFee} underbilling has no notification; reconcile from this log`);
                  }
                  return;
                }
                // Bind the stamp to the QUOTED plan: the handoff token and
                // the slot signature verify independently, so a fee-bearing
                // quote could otherwise be submitted with an unrelated
                // signed slot (e.g. a lawn booking) and stamp the fee on a
                // visit the quote never priced (Codex #3500). The signed
                // service must intersect the draft's own line services; on
                // a mismatch nothing stamps and the draft stays LIVE for
                // the real plan's booking.
                const draftServices = new Set(
                  (estData?.engineResult?.lineItems || [])
                    .map((l) => l && l.service)
                    .filter(Boolean),
                );
                const signedFeeComponents = String(serviceKey || '').split('+').filter(Boolean);
                // Funnel keys are coarser than engine service keys: the
                // rodent funnel signs 'rodent' while the priced draft carries
                // 'rodent_bait' (and termite signs 'termite' for
                // 'termite_bait'). Normalize each signed component to the
                // priced family before the intersection, or a standalone
                // rodent quote never stamps its setup (codex #3591 r25 P1).
                const FUNNEL_TO_DRAFT_FAMILY = { rodent: ['rodent_bait'], termite: ['termite_bait'] };
                const draftHasComponent = (c) => draftServices.has(c)
                  || (FUNNEL_TO_DRAFT_FAMILY[c] || []).some((family) => draftServices.has(family));
                // EVERY signed component must be in the quoted plan — a
                // composite slot (e.g. lawn+pest) paired with a solo pest
                // quote would otherwise pass on the one overlapping
                // component and stamp/archive a quote that never priced the
                // composite visit (Codex #3500 r3).
                if (draftServices.size > 0
                  && (signedFeeComponents.length === 0
                    || !signedFeeComponents.every(draftHasComponent))) return;
                const { isMembershipCustomerRow } = require('../services/waveguard-existing-services');
                const freshCustomer = lockedOwnershipCustomers
                  .find(row => String(row.id) === String(custId));
                const activeMember = !!freshCustomer
                  && freshCustomer.active !== false
                  && isMembershipCustomerRow(freshCustomer);
                // Waiver disposition: an invoiceable booking CONSUMED the
                // draft, so a waived fee retires it (left open, a later
                // staff send/accept would invoice the frozen fee this
                // booking just waived — conversion does not consult the
                // live customer row). A NON-invoiceable solo visit is
                // different (Codex #3500 r2): the draft is the only path
                // staff can still invoice the SERVICE through — keep it
                // LIVE but freeze the ZERO-waiver into it, so conversion
                // bills the plan without ever re-adding the fee.
                const retireOrWaiveDraft = async (waivedReason) => {
                  if (allowStamp) {
                    await sp('estimates')
                      .where({ id: freshPricingEst.id })
                      .update({ archived_at: sp.fn.now(), updated_at: sp.fn.now() });
                  } else {
                    // Preserve the decision's KIND (codex #3591 r28 P1): the
                    // accept-time resolver honors a zero rodent decision only
                    // when kind survives — and strip the rodent setup row +
                    // its one-time share from the frozen draft (and the
                    // onetime_total scalar), or a later staff conversion
                    // scans the leftover row and charges the waived setup.
                    const priorKind = estData?.setupFeeQuote?.kind;
                    const frozenData = { ...estData, setupFeeQuote: { amount: 0, waived: waivedReason, ...(priorKind ? { kind: priorKind } : {}) } };
                    let removedSetup = 0;
                    if (priorKind === 'rodent_bait_setup') {
                      const { stripWaivedRodentSetupFromDraft } = require('./public-quote')._internals;
                      removedSetup = stripWaivedRodentSetupFromDraft(frozenData);
                    }
                    await sp('estimates')
                      .where({ id: freshPricingEst.id })
                      .update({
                        estimate_data: frozenData,
                        ...(removedSetup > 0
                          ? { onetime_total: Math.max(0, Math.round(((Number(freshPricingEst.onetime_total) || 0) - removedSetup) * 100) / 100) || null }
                          : {}),
                        updated_at: sp.fn.now(),
                      });
                  }
                };
                // The account-level member waiver is the MEMBERSHIP fee's
                // (codex #3591 r18 P1): a rodent bait-station setup is waived
                // only by another qualifying family, which the quote already
                // applied — a rodent-only Bronze member still owes it.
                const rodentSetupQuote = estData?.setupFeeQuote?.kind === 'rodent_bait_setup';
                if (activeMember && !rodentSetupQuote) {
                  await retireOrWaiveDraft('existing_member');
                  return;
                }
                // Rodent setup: the waiver is "any OTHER qualifying family on
                // the account", not plan membership — and the account can have
                // gained one between /calculate and this booking (a pest plan
                // accepted in another tab), leaving no pending claim for the
                // queuedElsewhere probe below to see (codex #3591 r37 P1).
                // Re-read the canonical qualifying keys under this lock and
                // waive when any family other than rodent_bait is present. A
                // lookup failure throws (fail closed — never stamps a fee the
                // rule may waive; the accept-side probes take the same posture).
                if (rodentSetupQuote) {
                  const { loadExistingQualifyingServiceKeys } = require('../services/waveguard-existing-services');
                  // strict (codex #3591 r72 P1): the default mode converts a
                  // failed read to [] — the throw this comment promises
                  // never happened, and the booking stamped a waived $99.
                  // planGate: false (codex #3591 r73 P1): the rule above is
                  // families, not membership — an unstamped qualifying row
                  // still waives.
                  const otherFamilies = (await loadExistingQualifyingServiceKeys(sp, custId, { strict: true, planGate: false }) || [])
                    .filter((key) => key !== 'rodent_bait');
                  if (otherFamilies.length > 0) {
                    await retireOrWaiveDraft('existing_member');
                    return;
                  }
                }
                // Stamp the obligation AND correlate it: source_estimate_id
                // links the parent to the quote that disclosed the fee (the
                // unminted-setup-fee obligation machinery keys off it), and
                // the draft is RETIRED (archived_at) under the same row lock
                // — a consumed quote must not stay open for staff to later
                // send/accept and have conversion charge the same fee twice.
                // A fresh wizard run revives it (/calculate clears
                // archived_at), minting a new live decision.
                // Cross-family race re-check (Codex #3489): another pest or
                // mosquito activation can queue a pending_setup_fee between
                // this quote's /calculate and this booking, while tier
                // enrollment is still asynchronous (the member check above
                // reads non-member) and a different service family bypasses
                // the same-family duplicate-series guard. ONE account setup
                // fee: any other nonzero claim in flight — the same
                // predicate decideSetupFeeQuote waives on — waives this
                // stamp too. The draft is still retired below so the
                // consumed quote cannot re-charge via a later staff accept.
                // A claim only counts while it can still be CONSUMED: the
                // claim row itself is live, or a non-cancelled series child
                // can still complete and mint it. A fully-cancelled series
                // otherwise waives every future plan forever (Codex #3489
                // follow-up).
                // The rodent setup is per-series and never self-waives
                // (codex #3591 r64 P1): only a claim booked from THIS
                // estimate counts — another property's in-flight rodent
                // stamp must not strip this series' required setup.
                const queuedElsewhere = await sp('scheduled_services as claim')
                  .where('claim.customer_id', custId)
                  .modify((qb) => { if (stampServiceRow?.id) qb.whereNot('claim.id', stampServiceRow.id); })
                  .modify((qb) => { if (rodentSetupQuote) qb.where('claim.source_estimate_id', freshPricingEst.id); })
                  .whereNotNull('claim.pending_setup_fee')
                  .whereNot('claim.pending_setup_fee', 0)
                  .where(function consumable() {
                    // A NEGATIVE stamp is completion's in-progress/crash-recovery
                    // marker — resume may still mint or heal it regardless of the
                    // row's status, so it ALWAYS suppresses a second claim. A
                    // positive claim consumes only while its row can still
                    // complete; a completed/skipped/terminal parent's claim is
                    // recoverable only through a live child (the EXISTS arm).
                    this.where('claim.pending_setup_fee', '<', 0)
                      .orWhereIn('claim.status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'])
                      // ...or while a PENDING completion attempt can still
                      // resume and mint it: a worker can commit the parent
                      // 'completed' and die before the claim step, leaving a
                      // positive claim that the resume will consume (Codex
                      // #3500 r3) — a second quote must keep waiving until
                      // that attempt resolves.
                      .orWhereExists(function pendingCompletion() {
                        this.select(sp.raw('1'))
                          .from('service_completion_attempts as sca')
                          .whereIn('sca.status', ['pending', 'side_effects_pending', 'side_effects_running'])
                          .whereRaw('(sca.service_id = claim.id OR sca.service_id IN (SELECT id FROM scheduled_services WHERE recurring_parent_id = claim.id))');
                      })
                      .orWhereExists(function liveChild() {
                        this.select(sp.raw('1'))
                          .from('scheduled_services as child')
                          .whereRaw('child.recurring_parent_id = claim.id')
                          // Only statuses that can still COMPLETE consume a
                          // claim — completed/skipped/no_show children are
                          // done and cannot mint it (Codex #3500).
                          .whereIn('child.status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
                      });
                  })
                  .first('claim.id');
                if (queuedElsewhere) {
                  await retireOrWaiveDraft('fee_already_queued');
                  return;
                }
                // A visit that cannot mint the fee (price-less solo
                // booking) must not carry a stranded stamp NOR consume the
                // draft — but every waiver above (membership race,
                // queued-elsewhere) has already run and retired the draft
                // where owed. The fee stays recoverable via staff
                // conversion of the still-live draft (Codex #3500).
                if (!allowStamp || !stampServiceRow?.id) return;
                await sp('scheduled_services')
                  .where({ id: stampServiceRow.id })
                  .update({
                    pending_setup_fee: frozenFee,
                    source_estimate_id: freshPricingEst.id,
                    updated_at: sp.fn.now(),
                  });
                await sp('estimates')
                  .where({ id: freshPricingEst.id })
                  .update({ archived_at: sp.fn.now(), updated_at: sp.fn.now() });
              });
    };

    // Deduped admin bell for a pricing strip, in the SAME transaction as
    // the strip (codex #3504 r8 hook): a stripped parent is invisible to
    // the stranded-recovery sweep (payment_method_preference cleared), so
    // a log-only strip lets the office perform an unbilled visit without
    // learning the live quote needs conversion. SAVEPOINT-wrapped: the
    // strip is the money-safety action and must never be voided by a bell
    // failure — a savepoint failure logs loud and the strip stands.
    // Deduped admin bell INSIDE the activation transaction, savepoint-
    // wrapped so a bell failure never voids the decision it rides with.
    // Shared by the pricing strips and the short-slot notice below.
    const notifySeriesOfficeBellInTx = async (trx, { dedupeKey, title, body, metadata, failLabel }) => {
      try {
        await trx.transaction(async (sp) => {
          await sp.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${dedupeKey}`]);
          const existingBell = await sp('notifications')
            .where({ recipient_type: 'admin' })
            .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
            .first('id');
          if (existingBell) return;
          const created = await require('../services/notification-service').create({
            recipientType: 'admin',
            category: 'alert',
            title,
            body,
            link: `/admin/customers?customerId=${custId}`,
            bell: true,
            metadata: { dedupeKey, customer_id: custId, ...metadata },
            connection: sp,
          });
          if (!created) throw new Error(`${failLabel} bell insert returned null`);
        });
      } catch (bellErr) {
        logger.warn(`[booking:confirm] ${failLabel} bell failed for ${metadata?.scheduled_service_id} (${failLabel} stands): ${bellErr.message}`);
      }
    };
    const notifySeriesStripInTx = async (trx, parentId, reason) => notifySeriesOfficeBellInTx(trx, {
      dedupeKey: `wizard-activation-stripped:${parentId}`,
      title: 'Self-booked plan did not activate',
      body: `A self-booked recurring plan for customer ${custId} could not activate (${reason}). The booked first visit was kept but its per-application pricing was removed — convert the live quote to schedule and bill the plan.`,
      metadata: { scheduled_service_id: parentId, reason },
      failLabel: 'strip',
    });

    // Shared activation: series + conflict sweep + fee stamp + draft
    // retirement in ONE transaction, with the parent's billable pricing
    // STRIPPED on drift or failure — the all-or-nothing contract (codex
    // #3504 P0s). Idempotent via the duplicate-series guard and the
    // locked-draft shape recheck, so the crash-retry replay can safely
    // re-run it for a parent that committed billable but never activated.
    const activateWizardSeries = async (seriesParentRow) => {
      // Set when the parent's reservation is extended to the program
      // duration (codex #3504 r21): the confirm response serializes the
      // pre-activation booking row, so the caller patches end_time /
      // duration_minutes from this or the customer sees the funnel's
      // shorter reservation while the database holds the longer one.
      let parentExtension = null;
      try {
        const outcome = await runSeriesTxWithOwnerRetry(db, async (trx) => {
          const activationOwnershipSnapshot = (
            await loadEstimateOwnershipSnapshots(trx, [pricing_estimate_id])
          )[0];
          // Rung 1 FIRST (scheduling/occupancy.js ORDERING CONTRACT — the
          // per-date occupancy locks precede every other lock, and taking
          // them after the comms/row locks below can deadlock with normal
          // scheduling writers; codex #3504 r3 hook). The dates this plan
          // will seed are pre-computed with the seeder's own deterministic
          // planner (plain reads, nothing locked or written), plus the
          // parent's own date; the actual seeded dates are re-verified
          // against this locked set after seeding and any drift aborts the
          // transaction (fail-safe strip, never an unordered lock).
          const plannedSeedDates = await RecurringAppointmentSeeder.planFollowUpSeedDates(trx, seriesParentRow, {
            pattern: wizardSeriesPlan.pattern,
            plannedCount: wizardSeriesPlan.visits,
            skipWeekends: true,
            weekendShift: 'forward',
          });
          const { acquireOccupancyLocks } = require('../services/scheduling/occupancy');
          const lockedSeedDates = [...new Set([slotDateStr, ...plannedSeedDates])].filter(Boolean).sort();
          await acquireOccupancyLocks(trx, lockedSeedDates);
          const lockedSeedDateSet = new Set(lockedSeedDates);
          const activationOwnershipCustomerIds = estimateOwnershipCustomerIds(
            activationOwnershipSnapshot,
            custId,
          );
          for (const id of activationOwnershipCustomerIds) await lockCustomerComms(trx, id);
          // Customer row lock BEFORE any scheduled_services row lock/write in
          // this transaction (Codex #4716 r2 P1): the parent-row FOR UPDATE
          // just below (lockedParent) used to run first, with the customer
          // row only locked later (the bookedCustomerRow read, further
          // down) — the opposite of executeMerge's order (customer row
          // FOR UPDATE first, THEN its scheduled_services FK/address
          // sweep). A concurrent merge holding the customer row while
          // waiting on THIS parent row, alongside this activation holding
          // the parent row while waiting on the customer row, is a
          // deadlock Postgres resolves by aborting one side. Taking it
          // here, before lockedParent, puts this transaction on the same
          // customer -> row order as the merge and every other creator in
          // this file.
          const activationOwnershipCustomers = await lockCustomerAccountRows(
            trx,
            activationOwnershipCustomerIds,
            { forUpdate: true, columns: ['*'] },
          );
          // Duplicate-confirmation idempotency (codex #3504 r2 P1): a replay
          // can observe the pricing draft still live BEFORE the winner's
          // activation commits, pass the replay pre-checks, and wait here on
          // the comms lock. By the time it proceeds the winner has archived
          // the draft — which reads as pricing drift below and would strip
          // the WINNER's activated parent price while its billable children
          // survive. The parent only becomes recurring inside this
          // activation (markParentRecurring), so an is_recurring parent
          // under the lock IS a completed activation: return success and
          // touch nothing.
          // FOR UPDATE (codex #3504 r7): cancellation writers (e.g.
          // transitionJobStatus) do not take the comms advisory lock, so
          // without the row lock a staff cancel can commit between this
          // read and the seed — markParentRecurring would then flip a
          // CANCELLED parent recurring and insert billable children. The
          // row lock holds through the transaction: a concurrent cancel
          // now either commits first (the priced-state check below reads
          // it and skips) or waits for this activation to finish.
          const lockedParent = await trx('scheduled_services')
            .where({ id: seriesParentRow.id })
            .forUpdate()
            .first('id', 'customer_id', 'is_recurring', 'status', 'payment_method_preference',
              'estimated_price', 'create_invoice_on_complete', 'source_estimate_id',
              'scheduled_date', 'window_start', 'window_end', 'technician_id',
              'service_type', 'service_id',
              ...((await trx.schema.hasColumn('scheduled_services', 'source_estimate_generation')) ? ['source_estimate_generation'] : []));
          // Re-key on a merge that moved this parent under us (Codex #4716
          // r3 P1): a merge can commit between the booking's own
          // transaction and this post-commit activation, repointing
          // seriesParentRow.customer_id to the winner while this
          // transaction still holds (and was handed) the retired loser's
          // row lock. Without this check the duplicate-series guard below
          // reads the LOSER's series, seedFollowUpsForParent/markParent-
          // Recurring seed children under the LOSER, and the draft-owner
          // check further down compares the winner's fresh draft against
          // the stale loser id — reading an unchanged quote as drift and
          // stripping the moved visit's price/payment/invoice flag instead
          // of activating the plan. Abort for a retry under the real owner
          // rather than letting any of that run against the wrong customer.
          if (lockedParent && String(lockedParent.customer_id) !== String(custId)) {
            throw new SeriesOwnerMovedError(lockedParent.customer_id, lockedParent);
          }
          // Keep the in-memory parent's customer_id in sync with the
          // locked row (a no-op on the normal path; on a retry after a
          // SeriesOwnerMovedError it carries the new owner forward into
          // seedFollowUpsForParent below, which builds every seeded
          // child's customer_id off THIS object).
          if (lockedParent) seriesParentRow.customer_id = lockedParent.customer_id;
          if (lockedParent && lockedParent.is_recurring) {
            // is_recurring alone is NOT activation-owned evidence (codex
            // #3504 r18): staff can make the committed parent recurring
            // from the schedule editor before a crash-retry replay, with
            // the wizard draft still live and no seeded children. The
            // activation archives its draft in the SAME transaction as
            // markParentRecurring, so the archived draft is the durable
            // proof a completed activation owns this row; a live draft
            // beside a recurring parent means the office took the series
            // over — seed nothing, archive nothing, and bell the office to
            // reconcile the still-live quote against their series.
            // PARENT-scoped evidence (codex #3504 r23): the shared draft's
            // archived_at is cleared by any later wizard rerun, so it is
            // not this parent's marker — its seeded children are (seeded
            // in the same transaction as markParentRecurring; every
            // seedable plan has ≥2 visits; rows persist even cancelled).
            const activationChild = await trx('scheduled_services')
              .where({ recurring_parent_id: seriesParentRow.id })
              .first('id');
            if (activationChild) return { alreadyActivated: true };
            await notifySeriesOfficeBellInTx(trx, {
              dedupeKey: `wizard-activation-foreign-recurring:${seriesParentRow.id}`,
              title: 'Self-booked plan: office series pre-empted activation',
              body: `A self-booked recurring plan for customer ${custId} committed its first visit, but that visit was made recurring by staff before the plan activated and the quote draft is still live. The self-booked plan did NOT seed or archive — reconcile the live quote against the office-scheduled series (price, cadence, setup fee).`,
              metadata: { scheduled_service_id: seriesParentRow.id, source_estimate_id: pricing_estimate_id },
              failLabel: 'foreign-recurring',
            });
            logger.warn(`[booking:confirm] wizard-series parent ${seriesParentRow.id} is recurring but its draft ${pricing_estimate_id} is still live — staff-made series, activation skipped (office belled)`);
            return { stale: true, foreignRecurring: true };
          }
          // The locked parent must still BE the billable row this closure
          // priced (codex #3504 r6 hook P0): the stranded-activation
          // recovery sweep (or any other writer) can strip/cancel the
          // parent while a delayed activation waits on the comms lock —
          // seeding billable children from the stale in-memory row would
          // then produce a series whose parent never bills the first
          // application (underbills the quoted annual). Any mismatch =
          // stale: seed nothing, touch nothing (there is no pricing left
          // to strip — the mismatch IS the strip or a cancellation).
          if (!lockedParent
            || !['pending', 'confirmed'].includes(String(lockedParent.status || ''))
            || lockedParent.payment_method_preference !== 'pay_at_visit'
            || lockedParent.create_invoice_on_complete !== true
            || Number(lockedParent.estimated_price) !== Number(visitPrice)
            || String(lockedParent.source_estimate_id || '') !== String(pricing_estimate_id)
            // Service IDENTITY too (codex #3504 r27): an admin can switch
            // the committed visit's service while activation waits on its
            // locks; seeding the quoted family onto a re-typed visit (and
            // overwriting the staff-chosen catalog identity) is drift.
            || RecurringAppointmentSeeder.serviceKeyFor({ service_type: lockedParent.service_type })
              !== RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType })
            || (lockedParent.service_id != null && seriesParentRow.service_id != null
              && String(lockedParent.service_id) !== String(seriesParentRow.service_id))) {
            logger.warn(`[booking:confirm] wizard-series parent ${seriesParentRow.id} no longer matches its priced state under lock (stripped/cancelled concurrently) — activation skipped`);
            return { stale: true };
          }
          // Placement must be unchanged too (codex #3504 r9): a reschedule
          // that commits between the booking transaction and this row lock
          // leaves status/pricing intact, but seeding from the stale
          // in-memory parent would anchor every child (and the pre-locked
          // occupancy plan) to the OLD date/window — the activated cadence
          // detaches from the visit that actually happens. Any move =
          // drift: strip (with the office note + bell) and let the office
          // convert from the live draft around the placement they chose.
          const lockedDateStr = typeof lockedParent.scheduled_date === 'string'
            ? lockedParent.scheduled_date.slice(0, 10)
            : (lockedParent.scheduled_date instanceof Date
              ? lockedParent.scheduled_date.toISOString().slice(0, 10)
              : String(lockedParent.scheduled_date || '').slice(0, 10));
          const parentDateStr = typeof seriesParentRow.scheduled_date === 'string'
            ? seriesParentRow.scheduled_date.slice(0, 10)
            : (seriesParentRow.scheduled_date instanceof Date
              ? seriesParentRow.scheduled_date.toISOString().slice(0, 10)
              : String(seriesParentRow.scheduled_date || '').slice(0, 10));
          const timeKey = (v) => String(v || '').slice(0, 5);
          if (lockedDateStr !== parentDateStr
            || timeKey(lockedParent.window_start) !== timeKey(seriesParentRow.window_start)
            || timeKey(lockedParent.window_end) !== timeKey(seriesParentRow.window_end)
            || String(lockedParent.technician_id || '') !== String(seriesParentRow.technician_id || '')) {
            await trx('scheduled_services')
              .where({ id: seriesParentRow.id })
              .update({
                estimated_price: null,
                payment_method_preference: null,
                create_invoice_on_complete: false,
                notes: trx.raw("COALESCE(notes, '') || ' — self-booked plan did not activate (visit was moved before the plan started); office converts from the live quote'"),
                updated_at: trx.fn.now(),
              });
            await notifySeriesStripInTx(trx, seriesParentRow.id, 'the first visit was moved before the plan activated');
            logger.warn(`[booking:confirm] wizard-series parent ${seriesParentRow.id} placement changed before activation (date/window/technician) — pricing stripped, plan not seeded`);
            return { stale: true };
          }
          // Re-resolve the plan and price against the LOCKED draft (codex
          // #3504 r1): /calculate refreshes drafts in place, so the
          // pre-transaction plan/price can be stale — a monthly-12 quote
          // changed to seasonal-9 must not commit a stale 12-visit series
          // at stale per-visit amounts. Any drift = skip seeding entirely
          // (single visit; office schedules from the live draft).
          const { resolveWizardSeriesPlan: freshPlanFor, resolveBookingVisitPrice: freshPriceFor } = require('../services/booking-pay-at-visit');
          const lockedDraft = await trx('estimates')
            .where({ id: pricing_estimate_id })
            .forUpdate()
            .first();
          // Full self-serve shape revalidation under the lock (codex
          // #3504): a concurrent refresh/promotion can leave the same
          // recurring line on an archived/promoted/commercial/mixed draft.
          const { wizardDraftSelfServeBookable: lockedShapeOk } = require('../services/booking-pay-at-visit');
          const lockedDraftOwned = estimateOwnershipMatchesLockedRows(
            activationOwnershipSnapshot,
            lockedDraft,
            custId,
            activationOwnershipCustomers,
          );
          const freshPlan = (lockedDraftOwned && lockedShapeOk(lockedDraft))
            ? freshPlanFor(lockedDraft, RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType }))
            : null;
          const freshPriced = freshPlan
            ? freshPriceFor({ estimate: lockedDraft, serviceKey: RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType }), bookingVisits: freshPlan.visits })
            : null;
          // PROPERTY identity under the lock (codex #3504 r15): the plan/
          // price compare above is blind to a /calculate refresh that kept
          // the same service, cadence, and annual but moved the draft to
          // ANOTHER address (the wizard reuses the draft row). The visit
          // was booked at the customer row's on-file address (the booking
          // gate refuses any other), so the locked draft must still quote
          // THAT property — otherwise the activation would seed, scope,
          // and stamp a series for a property the customer did not book.
          // Uncertain parses read as a different property (fail closed).
          // FOR UPDATE (codex #3504 r19): re-acquires the same customer row
          // this transaction already locked at its top (Codex #4716 r2 —
          // re-entrant no-op within one transaction), still BEFORE the
          // recurring-series advisory guard below, to keep the
          // estimate-converter's customer→series lock order (it locks
          // customers FOR UPDATE first, then takes the same advisory). This
          // query's own job is the address columns for the property compare
          // below; FOR UPDATE stays on it deliberately so the read never
          // regresses to unlocked if the top-of-transaction lock is ever
          // refactored away.
          const bookedCustomerRow = await trx('customers')
            .where({ id: custId })
            .forUpdate()
            .first('address_line1', 'address_line2', 'city', 'state', 'zip');
          const { estimateQuotesCustomerAddress } = require('../services/estimate-property-linkage');
          const quotedPropertyIsBooked = !!lockedDraft
            && !!bookedCustomerRow
            && estimateQuotesCustomerAddress(lockedDraft.address, bookedCustomerRow);
          // GENERATION bind (codex #3504 r25): the parent carries the
          // draft generation it was priced from (source_estimate_generation,
          // migration 20260827000001). A crash-retry that arrives after
          // /calculate rewrote the draft could otherwise pass every content
          // check (same family + first-visit price on a different cadence)
          // and seed the NEWER quote's cadence onto the OLDER parent while
          // archiving the newer handoff. When the parent is stamped, the
          // locked draft must be that exact generation — else drift.
          const draftGenerationMatches = !lockedParent?.source_estimate_generation
            || (!!lockedDraft?.updated_at
              && new Date(lockedDraft.updated_at).getTime() === new Date(lockedParent.source_estimate_generation).getTime());
          if (!freshPlan
            || !quotedPropertyIsBooked
            || !draftGenerationMatches
            || freshPlan.pattern !== wizardSeriesPlan.pattern
            || freshPlan.visits !== wizardSeriesPlan.visits
            || !freshPriced
            // BOTH legs of the anchored split must agree — two annuals can
            // share a floored follow-up amount while the remainder-bearing
            // parent amount differs (codex #3504 P0).
            || freshPriced.followUpAmount !== followUpVisitPrice
            || freshPriced.amount !== visitPrice) {
            // The parent already committed with pay-at-visit pricing from
            // the PRE-lock read — a drifted draft (concurrent /calculate
            // refresh, promotion, or a rival slot's booking consuming it)
            // must not leave a billable visit priced off a quote that no
            // longer says that (codex #3504 P0). Strip the pricing in the
            // SAME transaction as the decision: the visit survives as a
            // price-less single booking and the office converts from the
            // live draft, exactly the pre-feature behavior.
            await trx('scheduled_services')
              .where({ id: seriesParentRow.id })
              .update({
                estimated_price: null,
                payment_method_preference: null,
                create_invoice_on_complete: false,
                notes: trx.raw("COALESCE(notes, '') || ' — self-booked plan did not activate (quote changed); office converts from the live quote'"),
                updated_at: trx.fn.now(),
              });
            await notifySeriesStripInTx(trx, seriesParentRow.id, 'the quote changed while the booking was confirming');
            logger.warn(`[booking:confirm] wizard-series plan drifted under lock for ${seriesParentRow.id} — seeding skipped, parent pricing stripped (price-less single visit kept)`);
            return { stale: true };
          }
          // Per-property duplicate scope from the TRUSTED locked draft
          // (codex #3504 r4): without it the customer+family guard reads a
          // multi-property customer's property-A series as a duplicate of
          // the property-B plan just quoted and strips the new parent's
          // pricing. Shared builder with every estimate-converter guard
          // call; a scope-build failure falls back to null — the exact
          // legacy guard (over-suppression, never a double series).
          let seriesAddressScope = null;
          try {
            const { buildSeriesAddressScope } = require('../services/estimate-converter');
            seriesAddressScope = await buildSeriesAddressScope(trx, lockedDraft, custId);
          } catch (scopeErr) {
            logger.warn(`[booking:confirm] series address scope build failed for ${seriesParentRow.id} (legacy guard applies): ${scopeErr.message}`);
          }
          const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
            customerId: custId,
            serviceId: seriesParentRow.service_id || null,
            serviceType: seriesParentRow.service_type || resolvedServiceType,
            excludeParentId: seriesParentRow.id,
            serviceAddressScope: seriesAddressScope,
          });
          if (guardError) logger.warn(`[booking:confirm] duplicate-series guard failed (wizard-series seeding proceeds): ${guardError.message}`);
          if (matches.length > 0) {
            // An active series already exists — this booking's plan does
            // NOT activate, so the new parent must not stay billable at
            // annual/N pricing (an extra auto-invoiced visit; codex #3504
            // P0). Strip atomically with the decision; the draft stays
            // live for the office, but the waiver rechecks still run so a
            // fee this customer no longer owes freezes to zero.
            await trx('scheduled_services')
              .where({ id: seriesParentRow.id })
              .update({
                estimated_price: null,
                payment_method_preference: null,
                create_invoice_on_complete: false,
                updated_at: trx.fn.now(),
              });
            // Duplicate-kept strips ring the SAME deduped bell as the
            // drift/failure strips (codex #3504 r9): the stripped row is
            // invisible to the recovery sweep, and the activity-log entry
            // alone is passive — the office must decide whether this extra
            // visit rides the existing series or gets billed another way.
            await notifySeriesStripInTx(trx, seriesParentRow.id, 'the customer already has an active series for this service');
            await stampDisclosedSetupFee(trx, {
              allowStamp: false,
              stampServiceRow: seriesParentRow,
              ownershipSnapshot: activationOwnershipSnapshot,
            });
            return { kept: matches[0] };
          }
          const activationFamilyKey = RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType });
          // Children seed at the CATALOG row's duration when it resolves
          // (codex #3504 r10): a coarse funnel duration that undershoots
          // the cadence catalog's owner-directed default would release
          // each follow-up's slot early and overlap the next job (mosquito
          // booked 45 vs catalog 60 until the 2026-08-27 ruling aligned
          // the funnel at 60; the guard stays for any future drift). The
          // parent's signed slot is not rewritten — only the follow-ups.
          // The converter's duration AUTHORITY comes first (codex #3504
          // r12): lawn/palm/tree book flat 60-minute slots and their
          // catalog identity links are deliberately duration-silent — the
          // lawn rows' 45-minute catalog default CONTRADICTS the slot
          // authority and would release each follow-up early. Only a
          // family the authority leaves null (mosquito) falls through to
          // the stamped catalog row's default, then to the funnel duration.
          const { durationMinutesForRecurringService } = require('../services/estimate-converter');
          const authorityDuration = durationMinutesForRecurringService(
            { service: activationFamilyKey },
            wizardSeriesPlan.pattern,
            { service_type: resolvedServiceType },
          );
          let seededChildDuration = Number(authorityDuration) > 0 ? Number(authorityDuration) : duration;
          if (activationFamilyKey === 'palm_injection') {
            // Recurring palm bills per-application against the RECURRING
            // catalog row: a name-only 'Palm Injections' visit resolves the
            // ONE-TIME palm_injection completion profile, whose typed
            // completion invoices work the plan already billed — the exact
            // money bug the converter's palm doctrine fails closed on
            // (codex #3349 r15; #3504 r4). Stamp the semiannual catalog id
            // on the parent BEFORE seeding so every child inherits it
            // (seeder copyIfPresent: service_id + service_key_snapshot);
            // catalog row missing ⇒ the plan cannot bill correctly ⇒ abort
            // (rollback + the outer catch's fail-safe strip — the visit
            // survives price-less and office-scheduled, pre-feature
            // behavior).
            const palmCatalogRow = await trx('services')
              .where({ service_key: 'palm_injection_semiannual' })
              .first('id', 'default_duration_minutes');
            if (!(Number(authorityDuration) > 0) && Number(palmCatalogRow?.default_duration_minutes) > 0) {
              seededChildDuration = Number(palmCatalogRow.default_duration_minutes);
            }
            if (!palmCatalogRow?.id) {
              throw new Error('recurring palm catalog row (palm_injection_semiannual) unavailable — aborting series activation');
            }
            const palmPatch = { service_id: palmCatalogRow.id, updated_at: trx.fn.now() };
            // Snapshot moves with the id (codex #3485 r6): a later catalog
            // outage (ON DELETE SET NULL) must leave the key, not a
            // mutable-label resolution. Column-guarded like the converter's
            // relink patch.
            if (await trx.schema.hasColumn('scheduled_services', 'service_key_snapshot')) {
              palmPatch.service_key_snapshot = 'palm_injection_semiannual';
              seriesParentRow.service_key_snapshot = 'palm_injection_semiannual';
            }
            await trx('scheduled_services').where({ id: seriesParentRow.id }).update(palmPatch);
            seriesParentRow.service_id = palmCatalogRow.id;
          } else {
            // Cadence catalog identity for the other seedable families
            // (codex #3504 r6): the coarse funnel labels ('Mosquito
            // Control', 'Lawn Care', 'Tree & Shrub') cannot name a
            // cadence-specific catalog row at completion —
            // service-completion-profiles refuses ambiguous short-name
            // matches, so unstamped series fall back to the generic
            // profile. slot-reservation's exact-visit-count resolver is
            // the single authority (never re-implement its table); an
            // off-table combination stays unlinked, the documented
            // fail-open contract — unlike palm, no wrong-money identity
            // rides on it, so absence never aborts the activation.
            const { cadenceCatalogKeyForProfile } = require('../services/slot-reservation');
            const cadenceKey = cadenceCatalogKeyForProfile(
              { service: activationFamilyKey, visitsPerYear: wizardSeriesPlan.visits },
              false,
            );
            const catalogRow = cadenceKey
              ? await trx('services').where({ service_key: cadenceKey }).first('id', 'default_duration_minutes')
              : null;
            if (!(Number(authorityDuration) > 0) && Number(catalogRow?.default_duration_minutes) > 0) {
              seededChildDuration = Number(catalogRow.default_duration_minutes);
            }
            if (catalogRow?.id) {
              const cadencePatch = { service_id: catalogRow.id, updated_at: trx.fn.now() };
              if (await trx.schema.hasColumn('scheduled_services', 'service_key_snapshot')) {
                cadencePatch.service_key_snapshot = cadenceKey;
                seriesParentRow.service_key_snapshot = cadenceKey;
              }
              await trx('scheduled_services').where({ id: seriesParentRow.id }).update(cadencePatch);
              seriesParentRow.service_id = catalogRow.id;
            } else if (cadenceKey) {
              logger.warn(`[booking:confirm] cadence catalog row ${cadenceKey} missing — series ${seriesParentRow.id} stays name-resolved (fail-open)`);
            }
          }
          // Activation-time ADDRESS EVIDENCE on the parent (codex #3504
          // r14): the duplicate-series guard resolves an UNSTAMPED parent's
          // property through its source estimate, and a wizard parent's
          // source is the REUSABLE draft — the funnel revives and rewrites
          // that same row for the customer's next quote (any address), so
          // the older series would read as belonging to the newly quoted
          // property and strip the legitimate second-property booking. The
          // property linkage only stamps behind GATE_CUSTOMER_PROPERTIES
          // (and deliberately leaves primary-address rows unstamped), so
          // the parent carries its address ITSELF before the children seed
          // (copyIfPresent inherits it). The source is the BOOKED customer
          // row's on-file address — the property the visit was actually
          // booked at (r15) — which the drift check above has just proven
          // the locked draft still quotes; never the draft text itself,
          // which a refresh can rewrite. Coordinates stay — the funnel
          // geocoded this same address at booking.
          if (!String(seriesParentRow.service_address_line1 || '').trim()) {
            if (String(bookedCustomerRow?.address_line1 || '').trim()) {
              const addressStamp = {
                service_address_line1: bookedCustomerRow.address_line1,
                service_address_line2: bookedCustomerRow.address_line2 || null,
                service_address_city: bookedCustomerRow.city || null,
                service_address_state: bookedCustomerRow.state || 'FL',
                service_address_zip: bookedCustomerRow.zip || null,
              };
              await trx('scheduled_services')
                .where({ id: seriesParentRow.id })
                .update({ ...addressStamp, updated_at: trx.fn.now() });
              Object.assign(seriesParentRow, addressStamp);
            } else {
              logger.warn(`[booking:confirm] wizard-series parent ${seriesParentRow.id}: booked customer row has no street — parent stays unstamped (duplicate guard uses the primary-street heuristic)`);
            }
          }
          // The PARENT is reserved at the program duration too (codex
          // #3504 r13): if the funnel booked/signed the first visit at a
          // coarse duration shorter than the program's authority (mosquito
          // 45 vs 60 before the 2026-08-27 funnel alignment), stamping the
          // recurring identity alone left the first treatment
          // under-reserved. Now a no-op for mosquito (funnel = 60) and a
          // guard against future drift. Extend only when the extended
          // window is CLEAR — we hold the parent's date occupancy lock at
          // rung 1 and the SHARED tech-blind guard decides — mirroring the
          // booking row's own end/duration; a clash keeps the signed slot
          // and notes the row for the office rather than double-booking.
          const parentDurationNow = Number(seriesParentRow.estimated_duration_minutes) > 0
            ? Number(seriesParentRow.estimated_duration_minutes)
            : duration;
          if (seededChildDuration > parentDurationNow) {
            const { findConflictingVisits: parentExtensionGuard } = require('../services/scheduling/occupancy');
            const parentEndMin = timeToMin(slot_start) + seededChildDuration;
            const extendedEnd = `${String(Math.floor(parentEndMin / 60)).padStart(2, '0')}:${String(parentEndMin % 60).padStart(2, '0')}`;
            const extensionClashes = await parentExtensionGuard({
              db: trx,
              date: parentDateStr,
              windowStart: slot_start,
              windowEnd: extendedEnd,
              excludeServiceIds: [seriesParentRow.id],
              // Travel gap (GATE_SLOT_TRAVEL_GAP): the extended window must
              // clear the same drive + buffer the offered one did — an
              // extension can eat the gap without overlapping the next stop
              // (GH codex #3803 r3 P1). Same booking pin as the commit probe.
              travel: {
                lat: bookingLat,
                lng: bookingLng,
              },
              // The parent's own technician (GATE_MULTI_TECH_CONFIRM scopes the probe to that
              // route plus unassigned rows; gate off or unassigned = tech-blind, as before).
              technicianId: seriesParentRow.technician_id || null,
            });
            // Shift hours (GATE_TECH_SHIFT_HOURS): the commit checked the signed block against the
            // technician's shift. The longer block must fit it too. When it does not, the signed slot
            // stays and the office is told, as for adjacent work. A point-in-time read with no row
            // lock (see shiftExcluding): an hours change that lands after it is the same as one that
            // lands after this commit. Gate off: no read.
            const pastShift = extensionClashes.length === 0 && Boolean(await shiftExcluding(trx, seriesParentRow.technician_id,
              parentDateStr, { startMin: timeToMin(slot_start), endMin: parentEndMin }));
            if (extensionClashes.length === 0 && !pastShift) {
              await trx('scheduled_services')
                .where({ id: seriesParentRow.id })
                .update({ estimated_duration_minutes: seededChildDuration, window_end: extendedEnd, updated_at: trx.fn.now() });
              if (seriesParentRow.self_booking_id) {
                await trx('self_booked_appointments')
                  .where({ id: seriesParentRow.self_booking_id })
                  .update({ end_time: extendedEnd, duration_minutes: seededChildDuration });
              }
              seriesParentRow.estimated_duration_minutes = seededChildDuration;
              seriesParentRow.window_end = extendedEnd;
              parentExtension = { end_time: extendedEnd, duration_minutes: seededChildDuration };
            } else {
              await trx('scheduled_services')
                .where({ id: seriesParentRow.id })
                .update({
                  notes: trx.raw(pastShift
                    ? "COALESCE(notes, '') || ' — first visit reserved at the funnel duration; the program needs a longer slot but it does not fit the shift hours; office to adjust'"
                    : "COALESCE(notes, '') || ' — first visit reserved at the funnel duration; the program needs a longer slot but the following time is occupied; office to adjust'"),
                  updated_at: trx.fn.now(),
                });
              // The note alone is passive (codex #3504 r14): ring the
              // deduped office bell in the SAME transaction so the short
              // slot is acted on before the visit day — the signed slot is
              // the customer's confirmed time (kept, no persisted overlap);
              // aborting the plan or demoting a confirmed visit for a
              // 15-minute placement problem would trade a sale for a
              // roster edit the office makes in seconds.
              await notifySeriesOfficeBellInTx(trx, {
                dedupeKey: `wizard-activation-short-slot:${seriesParentRow.id}`,
                title: 'Self-booked plan: first visit reserved short',
                body: `A self-booked recurring plan for customer ${custId} activated, but its first visit (${parentDateStr} ${slot_start}) is reserved at the funnel's ${parentDurationNow}-minute slot while the program needs ${seededChildDuration} minutes and ${pastShift ? "the longer slot does not fit that technician's shift hours. Re-place" : 'the following time is already occupied. Move the neighbouring work or re-place'} this visit so the technician has the full slot.`,
                metadata: { scheduled_service_id: seriesParentRow.id, reserved_minutes: parentDurationNow, needed_minutes: seededChildDuration },
                failLabel: 'short-slot',
              });
              logger.warn(`[booking:confirm] wizard-series parent ${seriesParentRow.id} could not extend to ${seededChildDuration}min (${pastShift ? 'shift hours' : 'adjacent work'}) — signed ${parentDurationNow}min slot kept, office noted + belled`);
            }
          }
          const seedResult = await RecurringAppointmentSeeder.seedFollowUpsForParent(trx, seriesParentRow, {
            pattern: wizardSeriesPlan.pattern,
            plannedCount: wizardSeriesPlan.visits,
            skipWeekends: true,
            weekendShift: 'forward',
            durationMinutes: seededChildDuration,
            // Children's window must SPAN their duration — they inherit
            // the parent's window otherwise, and a 60-min catalog visit
            // inside the funnel's 45-min window would under-reserve
            // exactly the way the raw funnel duration did.
            ...(seededChildDuration !== duration ? (() => {
              const childEndMin = timeToMin(slot_start) + seededChildDuration;
              return { windowEnd: `${String(Math.floor(childEndMin / 60)).padStart(2, '0')}:${String(childEndMin % 60).padStart(2, '0')}` };
            })() : {}),
            source: source || 'self_booked',
            // FIXED-length plan, never Ongoing (codex #3504 hook P0): the
            // auto-extend maintenance templates every extension visit off
            // the PARENT's estimated_price — the remainder-bearing first
            // visit of the anchored split — so an Ongoing wizard series
            // would renew future cycles at N × the first-visit price and
            // overbill the quoted annual by the remainder every year. The
            // quote authorizes exactly `visits` visits at the quoted
            // annual; when the plan finishes, the maintenance queues the
            // standard plan_ending alert and the office renews at current
            // pricing.
            recurringOngoing: false,
            ...(followUpVisitPrice != null ? { estimatedPrice: followUpVisitPrice } : {}),
          });
          // Conflict guard for every seeded occurrence: the seeder only
          // nudges weekends/blackouts and inherits the parent's window, so
          // a generated date can land on existing work. The SHARED
          // tech-blind occupancy guard decides what occupies (AGENTS.md
          // booking conflict-check class; codex #3504 r2 P1 — a custom
          // tech-scoped predicate missed a DIFFERENT technician's visit):
          // findConflictingVisits covers every technician, live estimate
          // holds, and the windowless-row conventions. A colliding
          // follow-up KEEPS its date but drops its technician and flags
          // itself for office placement — never a silent double-booking,
          // never a silently shrunken plan.
          // The per-date occupancy locks were taken at rung 1 above from
          // the pre-computed plan. Every ACTUAL seeded date must fall
          // inside that locked set — a concurrent series write between
          // plan and seed can shift the builder's dates onto days this
          // transaction never locked, and sweeping an unlocked date would
          // race other scheduling writers. Abort instead (rollback + the
          // outer catch's fail-safe strip); never acquire a date lock
          // after the comms/row locks (codex #3504 r3 hook).
          // findConflictingVisits comes from scheduling/occupancy — its
          // exporting module: availability.js only imports the lock
          // helpers and does not re-export them (codex #3504 r3).
          const { findConflictingVisits } = require('../services/scheduling/occupancy');
          const seededDates = [...new Set((seedResult?.insertedRows || [])
            .map((r) => (typeof r?.scheduled_date === 'string'
              ? r.scheduled_date.slice(0, 10)
              : (r?.scheduled_date instanceof Date ? r.scheduled_date.toISOString().slice(0, 10) : null)))
            .filter(Boolean))].sort();
          const unplannedDate = seededDates.find((d) => !lockedSeedDateSet.has(d));
          if (unplannedDate) {
            throw new Error(`seeded follow-up date ${unplannedDate} fell outside the pre-locked plan — aborting activation`);
          }
          const seededRows = seedResult?.insertedRows || [];
          // Exclude the series' own rows (parent + every seeded sibling) —
          // the guard's documented batch-sweep semantics; siblings land on
          // distinct dates, so this only prevents self-matches.
          const sweepExcludeIds = [seriesParentRow.id, ...seededRows.map((r) => r?.id)].filter(Boolean);
          for (const row of seededRows) {
            if (!row?.id) continue;
            const rowDate = typeof row.scheduled_date === 'string'
              ? row.scheduled_date.slice(0, 10)
              : (row.scheduled_date instanceof Date ? row.scheduled_date.toISOString().slice(0, 10) : null);
            // A row the guard cannot window (missing date/window) returns no
            // conflicts — same fail-open the guard's own input contract keeps.
            const clashes = await findConflictingVisits({
              db: trx,
        includeInterviews: true,
              date: rowDate,
              windowStart: row.window_start,
              windowEnd: row.window_end,
              excludeServiceIds: sweepExcludeIds,
              // The technician the seeded row is saved with (the sweep below
              // drops it only AFTER a clash): scopes the probe to that route
              // only when techScopedConfirmActive(); null stays tech-blind.
              technicianId: row.technician_id || null,
              // Travel gap (GATE_SLOT_TRAVEL_GAP): the follow-up's own
              // stamped pin (the seeder copies the parent's lat/lng), else
              // the booking pin the parent commit measured with — the
              // mirrored guard every commit surface carries (pre-push P1).
              travel: seededRowPin(row, bookingLat, bookingLng),
            });
            if (clashes.length > 0) {
              // Demote the colliding occurrence to the documented
              // WINDOWLESS placeholder (findConflictingVisits: a
              // window_start-NULL row "stays inert") — clearing only the
              // technician left the row occupying the slot in the
              // tech-blind model, so the overlap persisted for every
              // availability/conflict consumer (codex #3504 r4). The visit
              // keeps its date and the plan keeps its count; the office
              // assigns a real window from the flag note.
              await trx('scheduled_services')
                .where({ id: row.id })
                .update({
                  technician_id: null,
                  window_start: null,
                  window_end: null,
                  notes: trx.raw("COALESCE(notes, '') || ' — auto-seeded follow-up: time conflicts with an existing visit; office to place'"),
                  updated_at: trx.fn.now(),
                });
              // Patch the RETURNED row too: insertedRows feeds the
              // reminder-registration loop, which must see this visit as
              // windowless and register the pre-closed placeholder — not
              // arm 72/24h reminders for the demoted time (codex #3504 r5).
              row.window_start = null;
              row.window_end = null;
            }
          }

          if (setupFeeHandoffEligible) {
            await stampDisclosedSetupFee(trx, {
              stampServiceRow: seriesParentRow,
              ownershipSnapshot: activationOwnershipSnapshot,
            });
          }
          // Fee-exempt families (lawn/tree quotes freeze no setup fee):
          // the stamp helper returns without consuming the draft, but the
          // series NOW EXISTS — correlate the parent and retire the draft
          // regardless, or the still-live handoff can be accepted/booked
          // again into duplicate billable visits (codex #3504 r1).
          // Idempotent with the fee path's own stamp + archive.
          await trx('scheduled_services')
            .where({ id: seriesParentRow.id })
            .whereNull('source_estimate_id')
            .update({ source_estimate_id: pricing_estimate_id, updated_at: trx.fn.now() });
          await trx('estimates')
            .where({ id: pricing_estimate_id, source: 'quote_wizard', status: 'draft' })
            .whereNull('archived_at')
            .update({ archived_at: trx.fn.now(), updated_at: trx.fn.now() });
          // Property stamping ATOMIC with the activation (codex #3504 r10):
          // the wizard draft row is REUSED — /calculate revives an archived
          // draft and overwrites its address — so any post-commit heal that
          // re-reads the draft could stamp THIS activated series with a
          // LATER quote's address. The draft is row-locked (forUpdate
          // above) in this transaction, so linking here reads the exact
          // address the plan was activated for, and a wizard re-run
          // serializes behind the commit. Shared accept-path mechanism;
          // never throws by contract (internally best-effort).
          // ...but "never throws" is NOT "never aborts the transaction"
          // (codex #3504 r15): the helper swallows its own SQL errors and
          // returns null, which leaves THIS PostgreSQL transaction in the
          // aborted state — the COMMIT below would then silently ROLLBACK
          // while the request reports the series, fee stamp, and draft
          // archive as activated. Run it inside an explicit SAVEPOINT and
          // roll back to it when the sub-transaction cannot be released;
          // the post-probe then proves the outer transaction is still
          // live (an aborted one throws here → outer catch → rollback +
          // fail-safe strip). Linkage stays non-blocking: the parent
          // already carries the booked address (stamp above).
          await trx.raw('SAVEPOINT wizard_activation_linkage');
          try {
            const { linkAcceptedEstimateProperty } = require('../services/estimate-property-linkage');
            await linkAcceptedEstimateProperty({
              estimateId: pricing_estimate_id,
              customerId: custId,
              database: trx,
              // Pin the visit stamps to THIS activation's rows (codex
              // #3504 r10 hook P0): the draft id is reused by later
              // quotes, and an unscoped stamp could retarget an OLDER
              // still-unstamped series sharing it.
              onlyServiceIds: sweepExcludeIds,
            });
            await trx.raw('RELEASE SAVEPOINT wizard_activation_linkage');
          } catch (linkErr) {
            logger.warn(`[booking:confirm] in-activation property linkage failed for ${seriesParentRow.id} (non-blocking, rolled back to savepoint): ${linkErr.message}`);
            await trx.raw('ROLLBACK TO SAVEPOINT wizard_activation_linkage');
          }
          // Transaction-health probe: throws if anything above left the
          // transaction aborted, so the activation can never "commit" as
          // a silent rollback.
          await trx.raw('SELECT 1');
          return { seedResult, parentExtension };
        }, {
          onOwnerChange: (newOwnerId) => { custId = newOwnerId; },
        });
        return outcome;
      } catch (err) {
        logger.error(`[booking:confirm] wizard-series seeding failed for ${seriesParentRow.id} (${wizardSeriesPlan.pattern}): ${err.message}`);
        // The rolled-back transaction took the series, stamp, and archive
        // with it — the committed parent must not stay billable for a plan
        // that never activated (codex #3504 P0). The strip runs under the
        // comms lock with an is_recurring re-check (codex #3504 r3 hook
        // P0): after THIS attempt rolls back, a waiting crash-retry replay
        // can activate the same parent — a bare unconditional strip would
        // then race it and remove the activated parent's first-visit price
        // while its billable children survive (the series underbills the
        // quoted annual). is_recurring is set only inside a committed
        // activation, so under the lock it cleanly separates the two.
        // Best-effort; if even this fails the loud error above is the ops
        // breadcrumb.
        try {
          await db.transaction(async (trx) => {
            await lockCustomerComms(trx, custId);
            const freshParent = await trx('scheduled_services')
              .where({ id: seriesParentRow.id })
              .first('id', 'is_recurring');
            if (!freshParent || freshParent.is_recurring) return;
            // Strip ONLY the exact priced state this activation minted
            // (codex #3504 r22): between the rollback and this lock an
            // admin reprice, a completion, or another writer can
            // legitimately change the row — the conditional update
            // re-checks the same predicate the activation's locked-parent
            // check uses, so an edited/performed visit is never blanked.
            const stripped = await trx('scheduled_services')
              .where({
                id: seriesParentRow.id,
                payment_method_preference: 'pay_at_visit',
                create_invoice_on_complete: true,
                source_estimate_id: pricing_estimate_id,
              })
              .whereIn('status', ['pending', 'confirmed'])
              .where('estimated_price', visitPrice)
              .update({
                estimated_price: null,
                payment_method_preference: null,
                create_invoice_on_complete: false,
                notes: trx.raw("COALESCE(notes, '') || ' — self-booked plan did not activate (seeding failed); office converts from the live quote'"),
                updated_at: trx.fn.now(),
              });
            if (!stripped) {
              logger.warn(`[booking:confirm] failure-cleanup strip skipped for ${seriesParentRow.id} — priced state changed under lock (edited/completed concurrently)`);
              return;
            }
            await notifySeriesStripInTx(trx, seriesParentRow.id, 'series seeding failed');
          });
        } catch (stripErr) {
          logger.error(`[booking:confirm] pricing strip after failed seeding ALSO failed for ${seriesParentRow.id}: ${stripErr.message}`);
        }
        return { failed: true };
      }
    };

    // Post-activation follow-through (codex #3504 r6) — property stamping
    // (the accept path's linkAcceptedEstimateProperty), tier sync ahead of
    // the tagger/welcome re-run. Everything keys off state that only
    // exists once the activation committed; every step is idempotent and
    // individually best-effort. The logic lives in the RECOVERY SERVICE
    // (codex #3504 r9): the in-request call is the fast path, and the
    // 10-minute heal sweep re-runs it for recently activated parents so a
    // worker death here can never permanently lose the property stamps.
    const runWizardActivationFollowThrough = async (parentRowId) => {
      const { runActivationFollowThroughForParent } = require('../services/wizard-series-activation-recovery');
      await runActivationFollowThroughForParent({
        id: parentRowId,
        customer_id: custId,
        source_estimate_id: pricing_estimate_id,
      });
    };

    // Acceptance ownership fan-out, post-commit only (the booking exists —
    // new or a double-submit replay). Best-effort here: a lost claim means
    // another booking already attached the record (the link on this visit
    // stays correlation-only); a transient failure is reconciled by the
    // daily runAcceptanceOwnershipSweep from scheduled_services.source_estimate_id.
    if (pendingAcceptanceClaim && txResult && txResult.ok !== false) {
      const { attachAcceptanceOwnership } = require('../services/estimate-acceptance-record');
      const claim = await attachAcceptanceOwnership(db, pendingAcceptanceClaim);
      if (!claim.attached && claim.outcome === 'not_claimable') {
        // Another booking's customer won the claim: this visit must not keep
        // correlating to someone else's estimate (GH Codex r7 P2). A replay
        // for the SAME customer is fine — the link is theirs.
        const owner = await db('estimates').where({ id: pendingAcceptanceClaim.estimateId }).first('customer_id');
        if (owner && owner.customer_id && String(owner.customer_id) !== String(custId)) {
          await db('scheduled_services')
            .where({ source_estimate_id: pendingAcceptanceClaim.estimateId, customer_id: custId })
            .update({ source_estimate_id: null });
          logger.warn(`[booking:confirm] estimate ${pendingAcceptanceClaim.estimateId} was claimed by another customer — unlinked this booking's visit(s)`);
        }
      } else if (!claim.attached) {
        logger.error(`[booking:confirm] acceptance ownership fan-out failed for estimate ${pendingAcceptanceClaim.estimateId} → customer ${custId}; the daily sweep will reconcile`);
      }
    }

    if (txResult.existing) {
      // The genuine lead(s) this replay's own conversion converted (lineage for the
      // closed preferred-time request's funnel-row cleanup).
      let replayConvertedLeadIds = [];
      await markBookingIntentsConverted(txResult.existing.id);
      // Replay heal (codex #3282 audit P1): if the original request crashed
      // between the booking commit and its promotion savepoint, the retry
      // takes THIS path and would otherwise never promote — the helper is
      // idempotent (returns false with no write when the row is already a
      // live customer), so run it contained on every replay. Skipped for
      // callbackVisit, matching the primary path: a free warranty callback
      // never promotes (codex #3282 r3 P2).
      if (!callbackVisit) {
        try {
          await promoteCustomerOnBooking(db, custId, { serviceType: resolvedServiceType });
        } catch (e) {
          logger.warn(`[booking:confirm] replay customer promotion failed (non-blocking) for customer=${custId}: ${e.message}`);
        }
      }
      logger.info(`[booking:confirm] Double-submit replay for customer ${custId} on ${slotDateStr} ${slot_start} — returning existing booking ${txResult.existing.id}`);
      // Crash-retry series activation (codex #3504 P0): the first request
      // can commit a billable pay-at-visit parent and die before the
      // activation transaction — this retry must finish the job.
      // Idempotent: the duplicate-series guard and the locked-draft shape
      // recheck no-op a completed activation, and the drift path strips a
      // stranded parent's pricing instead of seeding a stale plan.
      if (wizardSeriesPlan) {
        try {
          const replayParent = await db('scheduled_services')
            .where({ self_booking_id: txResult.existing.id })
            .whereNot('status', 'cancelled')
            .first('*');
          const hasChildren = replayParent
            ? await db('scheduled_services')
              .where({ recurring_parent_id: replayParent.id })
              .whereNot('status', 'cancelled')
              .first('id')
            : null;
          // Activation-pending marker: the pricing draft is STILL a live
          // wizard draft (activation archives it atomically). Children
          // absence alone re-runs annual plans forever, and
          // source_estimate_id can be stamped at parent INSERT by the
          // estimate-correlation path — neither distinguishes committed
          // from activated (codex #3504 P0s).
          const draftStillLive = await db('estimates')
            .where({ id: pricing_estimate_id, source: 'quote_wizard', status: 'draft' })
            .whereNull('archived_at')
            .first('id');
          // Bind the replay activation to THIS quote's own parent: the
          // replay lookup matches customer+date+start only, so a SECOND
          // live wizard quote confirming the same slot can be handed the
          // other quote's parent — activating this closure's plan on it
          // would seed this quote's cadence/price under that parent's
          // label and first-visit price (codex #3504 r3). Every parent
          // this flow mints carries the pricing draft's id (stamped at
          // INSERT via source_estimate_id, re-stamped by the fee paths),
          // so a mismatch here is never a genuine crash-retry.
          const replayParentIsOwn = replayParent
            && replayParent.source_estimate_id
            && String(replayParent.source_estimate_id) === String(pricing_estimate_id)
            && RecurringAppointmentSeeder.serviceKeyFor({ service_type: replayParent.service_type })
              === RecurringAppointmentSeeder.serviceKeyFor({ service_type: resolvedServiceType });
          let replaySeriesActivated = false;
          if (replayParentIsOwn
            && replayParent.payment_method_preference === 'pay_at_visit'
            && draftStillLive
            && !hasChildren) {
            const replayActivation = await activateWizardSeries(replayParent);
            // The replay response serializes the ORIGINAL booking row
            // (codex #3504 r22): echo an extended reservation here too.
            if (replayActivation?.parentExtension) Object.assign(txResult.existing, replayActivation.parentExtension);
            // Reminder rows for the replay-activated series (codex #3504
            // r5 hook): this path returns before the main registration
            // loop, so without this the parent (if the first request died
            // before registering it) and every replay-seeded child would
            // never enter appointment_reminders. registerAppointment is
            // idempotent per scheduled_service_id (already_registered
            // no-ops), a conflict-demoted child registers as the
            // pre-closed windowless placeholder, and no confirmation is
            // (re)sent from a replay.
            try {
              const replaySeeded = replayActivation?.seedResult?.insertedRows || [];
              // Gate on ACTIVATION SUCCESS, not on child count (codex
              // #3504 r6 hook): a one-visit annual plan activates with a
              // successful seedResult and zero children, and its PARENT
              // still needs the reminder rows a pre-registration crash
              // lost.
              if (replayActivation?.seedResult || replayActivation?.alreadyActivated) {
                const AppointmentReminders = require('../services/appointment-reminders');
                for (const row of [replayParent, ...replaySeeded].filter((r) => r?.id)) {
                  const rowDate = typeof row.scheduled_date === 'string'
                    ? row.scheduled_date.slice(0, 10)
                    : (row.scheduled_date instanceof Date
                      ? row.scheduled_date.toISOString().slice(0, 10)
                      : String(row.scheduled_date || '').slice(0, 10));
                  const windowless = !row.window_start;
                  const rowStart = windowless ? '08:00' : String(row.window_start).slice(0, 5);
                  await AppointmentReminders.registerAppointment(
                    row.id,
                    custId,
                    `${rowDate}T${rowStart}`,
                    row.service_type || resolvedServiceType,
                    'booking_followup',
                    {
                      sendConfirmation: false,
                      ...(windowless ? { closeReminderWindows: true } : {}),
                    },
                  );
                }
              }
            } catch (remErr) {
              logger.warn(`[booking:confirm] replay series reminder registration failed for ${txResult.existing.id} (self-heal sweep will recover): ${remErr.message}`);
            }
            // Same post-activation follow-through as the primary path
            // (property stamping, tier sync, tagger/welcome re-run) — a
            // replay-completed activation must not skip it, and an
            // alreadyActivated replay heals a first request that died
            // before its own follow-through (every step idempotent;
            // codex #3504 r6 + hook).
            if (replayActivation?.seedResult || replayActivation?.alreadyActivated) {
              replaySeriesActivated = true;
              await runWizardActivationFollowThrough(replayParent.id);
            }
          } else if (replayParentIsOwn && replayParent.is_recurring) {
            // Activation COMMITTED on a prior attempt (children exist,
            // draft archived — the activation branch above can't run), but
            // that attempt may have died before its follow-through: heal
            // the property stamps / tier sync / welcome on the retry —
            // every step is idempotent (codex #3504 r6 hook).
            replaySeriesActivated = true;
            await runWizardActivationFollowThrough(replayParent.id);
          }
          // Lead conversion on the REPLAY too (codex #3504 r7): the first
          // request can die after the activation commits but before the
          // primary path's conversion block, and this branch returns
          // before ever reaching it — the quote-wizard lead would stay in
          // its pre-sale stage despite a booked recurring plan. Same
          // idempotent call the primary path makes (enforceOriginating;
          // an already-won lead no-ops).
          if (replaySeriesActivated) {
            try {
              const { convertLeadFromEvent } = require('../services/lead-estimate-link');
              const replayConversion = await convertLeadFromEvent({
                source: 'recurring_service_booked',
                customerId: custId,
                enforceOriginating: true,
                excludeCallbackRequests: true,
                bookingId: txResult.existing.id,
              });
              if (replayConversion?.converted) replayConvertedLeadIds = replayConversion.leadIds || [];
            } catch (leadErr) {
              logger.warn(`[booking:confirm] replay lead conversion failed for ${txResult.existing.id} (non-blocking): ${leadErr.message}`);
            }
          }
        } catch (err) {
          logger.warn(`[booking:confirm] replay series activation skipped for ${txResult.existing.id}: ${err.message}`);
        }
      }
      // Waiver disposition on the REPLAY too (Codex #3500 r6): the first
      // request can commit and die before its post-commit waiver recheck,
      // leaving the consumed draft live with a positive setupFeeQuote that
      // staff conversion would charge even though this booking's
      // membership/queued waiver applies. Never a stamp from a replay
      // (allowStamp:false); idempotent — an archived or already-waived
      // draft no-ops at the shape check.
      if (setupFeeHandoffEligible) {
        try {
          await db.transaction(async (trx) => {
            await stampDisclosedSetupFee(trx, { allowStamp: false });
          });
        } catch (err) {
          logger.warn(`[booking:confirm] replay setup-fee waiver recheck failed for ${txResult.existing.id} (continuing): ${err.message}`);
        }
      }
      // Re-offer the inline card step on replay (Codex #2771 r2): if the
      // first response was lost after the pending card row landed, this
      // retry must still carry the /secure link — inline delivery
      // deliberately consumes no SMS claim, so without it the customer
      // would get neither the step nor a text. The funnel is idempotent
      // (an existing pending row returns the SAME link).
      let replaySecureCard = null;
      try {
        const replayServiceRow = await db('scheduled_services')
          .where({ self_booking_id: txResult.existing.id })
          .whereIn('status', ['pending', 'confirmed'])
          .first('id');
        if (replayServiceRow?.id) {
          const { requestCardForAppointment } = require('../services/appointment-card-request');
          const cardReq = await requestCardForAppointment({
            scheduledServiceId: replayServiceRow.id,
            trigger: 'book_flow',
            delivery: 'inline',
          });
          if (cardReq?.action === 'link_created' && cardReq.secureUrl) {
            replaySecureCard = { url: cardReq.secureUrl };
          }
        }
      } catch (err) {
        logger.warn(`[booking:confirm] replay card-request funnel failed for booking ${txResult.existing.id}: ${err.message}`);
      }
      // Fast-redeem on the REPLAY too (Codex #3178 r35 P2): the first
      // request can commit the booking + evidence and die before its own
      // redemption block — this retry IS the recovery path, and without it
      // a Charge Now / pay link in the next hour collects the full amount.
      // Idempotent: an already-redeemed offer has nothing left to claim.
      try {
        const replayVisit = await db('scheduled_services')
          .where({ self_booking_id: txResult.existing.id })
          .first('id', 'customer_id');
        if (replayVisit?.id && replayVisit.customer_id) {
          await require('../services/inspection-credit').redeemInspectionCreditForBooking({
            customerId: replayVisit.customer_id,
            scheduledServiceId: replayVisit.id,
            createdBy: 'system:inspection_credit_self_book_replay',
          });
        }
      } catch (err) {
        logger.warn(`[booking:confirm] replay credit redemption deferred to sweep for ${txResult.existing.id}: ${err.message}`);
      }
      // A first attempt that committed but died before its post-commit close
      // step leaves the customer's preferred-time request open: close it
      // (idempotent per lead + visit; closes as 'handled', never converts).
      if (!callbackVisit) {
        await closeBookedPreferredLeads(db, { customerId: custId, booking: txResult.existing, convertedLeadIds: replayConvertedLeadIds });
        // The first attempt's own attribution row may already exist: if so, the
        // request this booking closed no longer needs its funnel row.
        await dropSupersededPreferredFunnelRows(db, { booking: txResult.existing, convertedLeadIds: replayConvertedLeadIds });
      }
      return { ok: true, body: {
        booking: txResult.existing,
        confirmationCode: txResult.existing.confirmation_code,
        replayed: true,
        ...(replaySecureCard ? { secureCard: replaySecureCard } : {}),
      } };
    }

    const { booking, serviceRow } = txResult;
    // (new-booking intents already converted in the transaction above)

    // Appointment-type automations (tagging, prep guide emails) — same hook
    // the admin scheduling path runs. Post-commit and fire-and-forget so the
    // booking response never waits on it.
    {
      const AppointmentTagger = require('../services/appointment-tagger');
      void AppointmentTagger.onServiceScheduled(serviceRow.id)
        .catch((e) => logger.error(`[booking:confirm] appointment automations failed (non-blocking) for ${serviceRow.id}: ${e.message}`));
    }

    let followUpRows = [];
    // Duplicate-series guard: don't seed a SECOND active series of the same
    // service family — the booked visit itself stays (the customer chose it),
    // but the 3 seeded follow-ups are what mint a duplicate quarterly series
    // when the customer already has one running. Office sees the skip in the
    // activity log. Fail-open: a guard failure must not change seeding.
    //
    // Guard re-check + seeding share ONE transaction (P0: check-then-insert
    // race): running findActiveRecurringSeries detached from the seeding let
    // two concurrent bookings both see "no series" and both seed. The
    // booking itself committed above, so only the follow-up seeding rides
    // this transaction; checkActiveSeriesLocked serializes creators per
    // customer + service family, and the loser's re-check (under the lock)
    // sees the winner's committed series. A guard ERROR never rolls anything
    // back (the helper's savepoint absorbs it) — seeding proceeds as before.
    let duplicateSeriesKept = null;

    if (pestDuplicateKeptAtBooking) duplicateSeriesKept = pestDuplicateKeptAtBooking;
    if (shouldSeedQuarterlyPestFollowUps && !pestDuplicateKeptAtBooking) {
      try {
        const outcome = await runSeriesTxWithOwnerRetry(db, async (trx) => {
          const seedingOwnershipSnapshot = (
            await loadEstimateOwnershipSnapshots(trx, [pricing_estimate_id])
          )[0];
          // Rung 6 FIRST (Codex #3109 r37): admin/manual series creators
          // take customer-comms and THEN the series guard — this fresh
          // post-commit seeding transaction must acquire in the same
          // order, or concurrent creation for the same customer/service
          // deadlocks (the in-seeder acquire is then reentrant).
          const seedingOwnershipCustomerIds = estimateOwnershipCustomerIds(
            seedingOwnershipSnapshot,
            custId,
          );
          for (const id of seedingOwnershipCustomerIds) await lockCustomerComms(trx, id);
          // Customer row lock BEFORE the series-advisory lock (Codex #4716
          // r1 P1) — the same customer → series-advisory order admin-
          // schedule.js (~7186) and this file's own in-booking guard
          // (~2933) already use. executeMerge (customer-dedupe.js) holds
          // this customer's row FOR UPDATE while it waits on the
          // recurring-series-create advisory lock; seedFollowUpsForParent
          // below inserts child scheduled_services rows whose customer_id
          // FK takes a key-share lock on this same customer row. Without
          // this row lock taken FIRST, this transaction could hold the
          // advisory lock (via checkActiveSeriesLocked below) while
          // waiting on the customer row the merge already holds, and the
          // merge waits on the advisory lock this transaction holds — a
          // deadlock Postgres resolves by aborting one side.
          await lockCustomerAccountRows(trx, seedingOwnershipCustomerIds, { forUpdate: true });
          // Re-read the parent under lock and confirm it is STILL this
          // customer's (Codex #4716 r3 P1): a merge can commit between the
          // booking's own transaction and this post-commit one, repointing
          // serviceRow.customer_id to the winner while this transaction
          // still holds (and was handed) the retired loser's row lock.
          // lockAndVerifySeriesParentOwner throws for a retry under the
          // real owner rather than letting the stale in-memory serviceRow
          // drive the duplicate guard and the seeded children below.
          const lockedParentRow = await lockAndVerifySeriesParentOwner(trx, {
            parentId: serviceRow.id,
            expectedCustomerId: custId,
          });
          if (!lockedParentRow) return { stale: true };
          const effectiveParent = { ...serviceRow, ...lockedParentRow };
          // Composite parents (Pest + add-ons) guard and seed as the PEST
          // family: serviceKeyFor on the joined label would classify the
          // series as mosquito/lawn and (a) miss an existing pest series
          // (duplicate seeding) and (b) mint children that look like full
          // combined visits at the pest cadence (#2957 codex r2).
          const compositePest = signedKeyComponents.length > 1 && signedKeyComponents.includes('pest_control');
          const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
            customerId: custId,
            serviceId: effectiveParent.service_id || null,
            serviceType: compositePest ? 'Pest Control' : (effectiveParent.service_type || resolvedServiceType),
            excludeParentId: effectiveParent.id,
          });
          if (guardError) logger.warn(`[booking:confirm] duplicate-series guard failed (seeding proceeds): ${guardError.message}`);
          if (matches.length > 0) {
            // Duplicate-kept ON PURPOSE (owner ruling 2026-08-27): the new
            // visit stays billable as a one-off beside the existing plan.
            // Stamp the durable reconciled marker so the stranded-
            // activation sweep — which now covers pest — can tell this
            // deliberate lone billable visit from a crash between the
            // booking commit and the seeding (migration 20260827000001;
            // column-guarded for pre-migration schemas).
            if (await trx.schema.hasColumn('scheduled_services', 'wizard_recovery_reconciled_at')) {
              await trx('scheduled_services')
                .where({ id: effectiveParent.id })
                .update({
                  wizard_recovery_reconciled_at: trx.fn.now(),
                  notes: trx.raw("COALESCE(notes, '') || ' — booked beside an existing pest plan; kept as a one-off visit (no second series seeded)'"),
                  updated_at: trx.fn.now(),
                });
            }
            return { kept: matches[0] };
          }
          const pestDuration = BOOKING_FUNNEL_SERVICE_DURATIONS.pest_control;
          const pestEndMin = timeToMin(slot_start) + pestDuration;
          const pestWindowEnd = `${String(Math.floor(pestEndMin / 60)).padStart(2, '0')}:${String(pestEndMin % 60).padStart(2, '0')}`;
          const seedResult = await RecurringAppointmentSeeder.seedFollowUpsForParent(trx, effectiveParent, {
            pattern: 'quarterly',
            plannedCount: 4,
            skipWeekends: true,
            weekendShift: 'forward',
            // Children of a composite parent are PEST-ONLY visits: pest
            // label, pest duration, pest window — the add-on services were
            // a first-visit bundle; their cadences are set up by the office
            // from the owner alert (v1 constraint, PR body).
            durationMinutes: compositePest ? pestDuration : duration,
            ...(compositePest ? { serviceType: 'Pest Control', windowEnd: pestWindowEnd } : {}),
            source: source || 'self_booked',
            // Follow-ups bill the even quotient — the parent already absorbed
            // the remainder cents — instead of inheriting the parent's price
            // (which would re-introduce the ±cents/year drift on the series).
            ...(followUpVisitPrice != null ? { estimatedPrice: followUpVisitPrice } : {}),
            // FIXED-length 4-visit plan, never Ongoing (owner ruling
            // 2026-08-27, Option A): the auto-extend maintenance templated
            // every renewal visit off the PARENT's remainder-bearing price,
            // overbilling each renewal cycle by the remainder cents. A fixed
            // plan files the plan_ending alert and the office renews — the
            // same shape the non-pest wizard series already use.
            recurringOngoing: false,
          });
          // WaveGuard setup fee (frozen wizard disclosure): stamped ONLY
          // here, atomically with the series that justifies it — a failed
          // or duplicate-skipped seeding leaves the parent fee-less, so the
          // completion mint can never bill a fee for a plan that was never
          // created. Everything runs in a SAVEPOINT (nested transaction):
          // a statement failure rolls back the stamp alone, never the
          // seeding (a bare try/catch would leave this trx aborted). Under
          // it, FOR UPDATE re-reads serialize with the /calculate in-place
          // draft refresh and with concurrent plan activation, so the
          // FROZEN amount stamped is the fee the committed draft actually
          // discloses and the customer is still not a member.
          // Fee eligibility is decided HERE, independent of the best-effort
          // visit-pricing block (whose catch deliberately lets a booking
          // proceed price-less — a pricing hiccup must not silently drop a
          // disclosed fee): a valid wizard-handoff token is re-verified
          // directly (cheap, pure HMAC), and every trust condition the
          // pricing path checks (draft shape, customer ownership) is
          // re-read fresh under the savepoint below.
          if (setupFeeHandoffEligible) {
            await stampDisclosedSetupFee(trx, {
              stampServiceRow: effectiveParent,
              ownershipSnapshot: seedingOwnershipSnapshot,
            });
            // NO catch here: an ERROR while deciding/stamping must abort
            // this whole seeding transaction - series and fee obligation
            // commit together or not at all, never a series with a
            // silently lost fee. The outer seeding catch logs it; the
            // booked visit itself stays.
          }
          return { seedResult };
        }, {
          onOwnerChange: (newOwnerId) => { custId = newOwnerId; },
        });
        if (outcome.kept) duplicateSeriesKept = outcome.kept;
        else if (outcome.seedResult) followUpRows = outcome.seedResult.insertedRows || [];
      } catch (err) {
        logger.error(`[booking:confirm] Quarterly follow-up seeding failed for ${serviceRow.id}: ${err.message}`);
      }
    }


    if (!shouldSeedQuarterlyPestFollowUps && !isOneTimeEstimateBooking
      && wizardSeriesPlan && paymentPref === 'pay_at_visit') {
      // NON-pest wizard series (owner GO 2026-08-26): the quote priced a
      // per-application recurring plan (e.g. monthly-12 mosquito) and this
      // booking is its first visit — seed the rest of the year at the
      // QUOTE's cadence, guard against a duplicate series, and stamp the
      // disclosed setup fee atomically with the series (the same
      // plan-activation contract the pest path keeps: no series, no fee).
      // Requires paymentPref === 'pay_at_visit': plan, per-visit price,
      // series, and fee land together or not at all — an unpriced booking
      // stays a single visit with the waiver-only disposition below.
      const seriesOutcome = await activateWizardSeries(serviceRow);
      // Echo the extended reservation on the response object (r21) — the
      // public shape allowlists end_time + duration_minutes.
      if (seriesOutcome?.parentExtension) Object.assign(booking, seriesOutcome.parentExtension);
      if (seriesOutcome?.kept) duplicateSeriesKept = seriesOutcome.kept;
      else if (seriesOutcome?.seedResult || seriesOutcome?.alreadyActivated) {
        followUpRows = seriesOutcome.seedResult?.insertedRows || [];
        // AWAITED, not fire-and-forget (codex #3504 r6 hook): a worker
        // exiting after the activation commit would otherwise lose the
        // property stamps for a secondary-property plan with no retry path
        // (each step is individually best-effort and never throws). Also
        // runs on alreadyActivated so a crash-retry that lost this step
        // heals it — every step is idempotent (linkage stamps only
        // unstamped rows, sync converges, tagger/welcome dedupe).
        await runWizardActivationFollowThrough(serviceRow.id);
      } else if (setupFeeHandoffEligible) {
        // Activation FAILED or went stale (seeding error, catalog abort,
        // locked-draft drift): no series activated and the draft usually
        // survives LIVE — run the same waiver-only disposition the solo
        // path runs (codex #3504 r8). Without it, a membership or a
        // queued setup-fee claim that arrived after the quote leaves the
        // draft's positive frozen fee standing, and a later office
        // conversion charges a fee the shared recheck would have waived.
        // allowStamp:false — never a stamp from a failure path; the
        // helper's shape checks no-op an archived draft.
        try {
          await db.transaction(async (trx) => {
            await stampDisclosedSetupFee(trx, { allowStamp: false, stampServiceRow: serviceRow });
          });
        } catch (err) {
          logger.warn(`[booking:confirm] post-failure setup-fee waiver recheck failed for ${serviceRow.id} (booking kept): ${err.message}`);
        }
      }

    } else if (!shouldSeedQuarterlyPestFollowUps && setupFeeHandoffEligible && !isOneTimeEstimateBooking) {
      try {
        // No series was created for this booking, so the stamp stays OFF
        // (plan activation + setup-fee billing ride staff conversion of
        // the draft — Codex #3500). The helper still ALWAYS runs with
        // allowStamp:false: the locked membership recheck and
        // queued-elsewhere waiver must freeze the zero-waiver into the
        // live draft, so a fee this customer no longer owes can never be
        // re-added at conversion.
        await db.transaction(async (trx) => {
          await stampDisclosedSetupFee(trx, { allowStamp: false, stampServiceRow: serviceRow });
        });
      } catch (err) {
        logger.error(`[booking:confirm] setup-fee waiver recheck failed for solo booking ${serviceRow.id} (booking kept): ${err.message}`);
      }
    }
    if (duplicateSeriesKept) {
      // Cadence-neutral wording (codex #3504 r5 P2): this block also fires
      // for non-pest wizard plans (monthly/seasonal mosquito, every-6-weeks
      // lawn/tree, semiannual palm) — "quarterly" would misreport what was
      // actually skipped in the ops log and the customer activity audit.
      logger.warn(`[booking:confirm] Skipped recurring follow-up seeding for booking ${serviceRow.id} — customer ${custId} already has an active recurring series (series ${duplicateSeriesKept.id}); existing series kept`);
      try {
        await db('activity_log').insert({
          customer_id: custId,
          action: 'recurring_series_skipped',
          description: `Self-booking on ${slotDateStr}: existing recurring series kept (${duplicateSeriesKept.service_type}, series #${duplicateSeriesKept.id}${duplicateSeriesKept.next_upcoming_date ? `, next visit ${duplicateSeriesKept.next_upcoming_date}` : ''}) — no second recurring series was seeded. The booked visit itself is unchanged.`,
        });
      } catch (noteErr) {
        logger.warn(`[booking:confirm] duplicate-series skip note failed: ${noteErr.message}`);
      }
    }

    // Dispatch-v2 reads scheduled_services directly; no legacy dispatch sync.

    // Declared at function scope so BOTH the reminder-registration block and the
    // SMS block (deliverConfirmationByChannel) below can see it. It was previously
    // declared inside the reminder try, so the sibling SMS block threw a swallowed
    // ReferenceError — silently skipping the customer confirmation and owner alert.
    // Best-effort require: the booking + scheduled_services are ALREADY committed
    // above, so a module-load failure here must not 500 a successful booking (the
    // global error middleware would also log req.body with booking PII). Both
    // usages below are inside try/catch, so a null AppointmentReminders is safe.
    let AppointmentReminders = null;
    try {
      AppointmentReminders = require('../services/appointment-reminders');
    } catch (err) {
      logger.error(`[booking:confirm] appointment-reminders module load failed (booking already committed; continuing best-effort): ${err.message}`);
    }

    try {
      for (const row of [serviceRow, ...followUpRows].filter(r => r?.id)) {
        const scheduledDate = row.id === serviceRow.id
          ? slotDateStr
          : (typeof row.scheduled_date === 'string'
              ? row.scheduled_date.slice(0, 10)
              : row.scheduled_date instanceof Date
                ? row.scheduled_date.toISOString().slice(0, 10)
                : String(row.scheduled_date || '').slice(0, 10));
        // A follow-up demoted to the windowless placeholder (conflict
        // sweep) registers PRE-CLOSED at the canonical 08:00 slot — the
        // office has not chosen its time, so falling back to the parent's
        // slot_start would arm 72/24h reminders for a time nobody picked
        // (codex #3504 r5; see registerAppointment's closeReminderWindows).
        const isWindowlessFollowUp = row.id !== serviceRow.id && !row.window_start;
        const windowStart = isWindowlessFollowUp
          ? '08:00'
          : String(row.window_start || slot_start || '08:00').slice(0, 5);
        // The primary visit confirms through the shared appointment_confirmation
        // flow (prefs/channel-aware, email fallback, reschedule link) — the
        // bespoke self_booking_confirmation template was retired 2026-07-06.
        // Follow-up series rows stay confirmation-free as before.
        await AppointmentReminders.registerAppointment(
          row.id,
          custId,
          `${scheduledDate}T${windowStart}`,
          row.service_type || resolvedServiceType,
          row.id === serviceRow.id ? 'booking_new' : 'booking_followup',
          {
            sendConfirmation: row.id === serviceRow.id,
            // The customer booked this themselves: the confirmation goes out
            // at once at any hour, not at 8 AM (owner 2026-11-02).
            ...(row.id === serviceRow.id ? { customerInitiated: true } : {}),
            ...(isWindowlessFollowUp ? { closeReminderWindows: true } : {}),
          },
        );
      }
    } catch (err) {
      logger.error(`[booking:confirm] Appointment reminder registration failed for ${serviceRow.id}: ${err.message}`);
    }

    // Customer confirmation is handled by registerAppointment above
    // (sendConfirmation: true on the primary row). Internal alert only here.
    try {
      const dateLabel = new Date(slotDateStr + 'T12:00:00').toLocaleDateString('en-US', {
        weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/New_York',
      });
      const startLabel = minToTime12(timeToMin(slot_start));

      // A free re-service (callbackVisit with no alertLabel) rings its own
      // reservice_self_booked bell from reservice-public.js (owner
      // 2026-10-05); this internal text would be a second alert for it.
      const reserviceOwnBell = !!callbackVisit && !callbackVisit.alertLabel;
      if (!reserviceOwnBell) {
        // A non-re-service internal caller (inspection-public.js's free
        // consultation) announces itself with its own alertLabel.
        const alertHead = callbackVisit ? callbackVisit.alertLabel : 'New self-booked appointment:';
        const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ') || 'A customer';
        // Was an internal text to the owner's phone, silenced since 2026-09 (services/owner-alerts.js).
        await require('../services/owner-alerts').recordOwnerAlert('self-booked', {
          action: 'look over a new self-booked visit',
          why: `${name} booked ${resolvedServiceType} for ${dateLabel}.`,
          subject: { type: 'visit', id: String(serviceRow.id) },
          text: `${alertHead}\n${name}\n${resolvedServiceType}\n${dateLabel} ${startLabel}\n${customer.city || ''}\nSource: ${source || 'portal'}\nCode: ${confCode}`,
          link: `/admin/customers?customerId=${encodeURIComponent(custId)}`,
          dedupeKey: `owner-alert:self-booked:${serviceRow.id}`,
          itemKeys: [serviceRow.id],
          metadata: { customerId: custId },
        });
      }
    } catch (err) {
      logger.error(`[booking:confirm] owner alert failed: ${err.message}`);
    }

    // A self-booked recurring series (quarterly pest follow-ups seeded above) is
    // the deal closing — convert the originating lead to won now rather than
    // waiting for the first visit to complete. enforceOriginating keeps the fuzzy
    // contact fallback from winning a later unlinked add-on lead sharing the
    // customer's phone/email; only a lead first contacted on/before the customer
    // signed up converts. Single unambiguous open lead only, idempotent.
    // Also convert when the booking is deep-linked from an accepted estimate
    // (?lead= present) — this covers one-time estimate-accepts that seed no
    // recurring series. `lead_id` is only a trigger flag; the conversion is
    // keyed off the VERIFIED customer, so the forgeable lead_id can never
    // convert a lead the booker doesn't own.
    let leadConversion = null;
    // Handoff-derived trigger (Codex #2964 r3): recovery-rebuilt /book links
    // and older quote links carry the estimate handoff but no ?lead= param,
    // so a non-pest/one-time booking (which seeds no series) would strand the
    // quote's lead in new_lead. A VERIFIED handoff names its wizard estimate,
    // and the wizard stamps estimate_data.lead_id — derive the trigger from
    // that when the client sent none. Trigger only, like lead_id itself: the
    // conversion below stays keyed off the VERIFIED customer with
    // enforceOriginating, so neither a forged lead_id nor a derived one can
    // convert a lead the booker doesn't own. Best-effort — the booking is
    // already committed.
    let leadTrigger = !!lead_id;
    if (!leadTrigger && followUpRows.length === 0 && pricing_estimate_id) {
      try {
        const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
        if (verifyEstimateHandoffToken(pricing_estimate_id, estimate_token)) {
          const handoffEstimate = await db('estimates').where('id', pricing_estimate_id).first();
          leadTrigger = !!(handoffEstimate?.source === 'quote_wizard' && handoffEstimate?.estimate_data?.lead_id);
        }
      } catch (err) {
        logger.warn(`[lead-trigger] handoff lead derivation failed for customer=${custId}: ${err.message}`);
      }
    }
    if (followUpRows.length > 0 || leadTrigger) {
      try {
        const { convertLeadFromEvent } = require('../services/lead-estimate-link');
        leadConversion = await convertLeadFromEvent({
          source: followUpRows.length > 0 ? 'recurring_service_booked' : 'self_booking_estimate',
          customerId: custId,
          enforceOriginating: true,
          bookingId: booking?.id || null,
          // The customer's own /book booking closes a preferred-time request as
          // 'handled' (closeBookedPreferredLeads below) — never wins it here.
          excludeCallbackRequests: true,
        });
      } catch (err) {
        logger.warn(`[lead-trigger] self-booking conversion failed for customer=${custId}: ${err.message}`);
      }
    }

    // A "Can't find a time?" request (GATE_BOOK_PREFERRED_TIME) from this same
    // customer is moot once they have booked, so the booking closes it (owner
    // ruling 2026-10-01): the customer's open request(s) move to the terminal
    // status 'handled' with one audit row and one admin FYI. No lead is won or
    // lost, no funnel row touched. Best-effort; runs whatever the gate reads (a
    // request already filed still closes). The replay branch does the same.
    // The genuine lead(s) this booking's own conversion converted: the lineage the
    // closed request's funnel-row cleanup needs when attributeSelfBooking writes
    // no row of its own (persisted on the close's audit row, and passed to the cleanup).
    const convertedLeadIds = leadConversion?.converted ? (leadConversion.leadIds || []) : [];
    if (!callbackVisit) {
      await closeBookedPreferredLeads(db, { customerId: custId, booking, convertedLeadIds });
    }

    // Persist an ad-tracked self-booking's click id onto a won lead so the
    // offline-conversion pipeline (data-manager qualified_lead / Meta CAPI) can
    // report it to Google/Meta by deterministic click id, not just hashed PII.
    // A cold ad click that books straight from the funnel has no lead otherwise,
    // so it would be invisible to ad optimization. Non-paid bookings mint
    // nothing but still get a channel-classified funnel row (deduped per
    // booking via self_booked_appointment_id); owned re-engagement links
    // (booking_recovery) are excluded — same journey completing, not a new
    // acquisition. Best-effort (booking is already committed); only mints
    // won leads for ad-tracked bookers with no lead on file. A booking that
    // just converted an existing lead records nothing here: the bridge
    // advanced that lead's own attribution row to booked already.
    // Callback visits skip attribution outright: a free re-service on an
    // existing plan is in-plan care, not an acquisition or re-engagement
    // journey — recording a funnel row would pollute channel reporting.
    if (!callbackVisit) {
      try {
        const { attributeSelfBooking } = require('../services/lead-estimate-link');
        const selfAttribution = await attributeSelfBooking({
          customerId: custId,
          attribution,
          serviceInterest: resolvedServiceType,
          // Only a customer this booking just created is a fresh paid acquisition;
          // a resolved existing customer is a repeat booker, not a new lead.
          customerCreated: !!createdCustomerId,
          selfBookedAppointmentId: booking?.id || null,
          bookingSource: source || null,
          leadConverted: !!leadConversion?.converted,
        });
        // The booking now has its own funnel row, so the funnel row of a request
        // this booking closed (here or in the submit's reconcile) is a duplicate of
        // the same journey: drop it (resolved from the close audit rows, verified
        // against the booking's row in the same statement; kept when none).
        if (selfAttribution?.attributed || convertedLeadIds.length) await dropSupersededPreferredFunnelRows(db, { booking, convertedLeadIds });
      } catch (err) {
        logger.warn(`[booking:confirm] self-booking attribution failed for customer=${custId}: ${err.message}`);
      }
    }

    // Card-on-file spec §3 Phase 5.4: the /book wizard's card step. The
    // customer is on the confirmation screen, so the funnel creates the
    // tokenized capture INLINE (no SMS, one-text stamp unconsumed) and the
    // wizard renders a "secure your booking" step linking to /secure/:token.
    // The funnel owns gate/exemptions/saved-card/dedup — exempt and
    // auto-secured bookings yield no step. Best-effort: the booking is
    // already committed, so a funnel failure never fails the response.
    // Callback visits skip it entirely: asking for a card to "secure" a
    // FREE re-service reads as a charge threat and the visit never invoices.
    let secureCard = null;
    if (!callbackVisit) try {
      const { requestCardForAppointment } = require('../services/appointment-card-request');
      const cardReq = await requestCardForAppointment({
        scheduledServiceId: serviceRow.id,
        trigger: 'book_flow',
        delivery: 'inline',
      });
      if (cardReq?.action === 'link_created' && cardReq.secureUrl) {
        secureCard = { url: cardReq.secureUrl };
      }
    } catch (err) {
      logger.warn(`[booking:confirm] card-request funnel failed for visit ${serviceRow.id}: ${err.message}`);
    }

    // Fast path only — the durable evidence was written in-transaction
    // above, so a crash here costs at most an hour (the sweep mints it).
    try {
      await require('../services/inspection-credit').redeemInspectionCreditForBooking({
        customerId: serviceRow.customer_id,
        scheduledServiceId: serviceRow.id,
        createdBy: 'system:inspection_credit_self_book',
      });
    } catch (err) {
      logger.warn(`[booking:confirm] inspection credit redemption failed for visit ${serviceRow.id}: ${err.message}`);
    }

    return { ok: true, body: { booking, confirmationCode: confCode, ...(secureCard ? { secureCard } : {}) } };
}

// Public shape for a self_booked_appointments row — an EXPLICIT allow-list,
// never `self_booked_appointments.*`. The raw row now persists the full
// attribution capture (gclid, _fbc/_fbp, full referrer, and landing_url —
// which can embed booking/estimate handoff tokens), and referrer_url carries
// the same class of data. Unauthenticated callers reach these rows with just
// a confirmation code (GET /status/:code) or the confirm response, so new
// columns stay private unless deliberately added here.
const PUBLIC_BOOKING_FIELDS = [
  'id', 'confirmation_code', 'status', 'date', 'start_time', 'end_time',
  'duration_minutes', 'service_type', 'customer_notes', 'source',
  'created_at', 'updated_at',
];
function toPublicBookingShape(row) {
  if (!row || typeof row !== 'object') return null;
  const out = {};
  for (const field of PUBLIC_BOOKING_FIELDS) {
    if (field in row) out[field] = row[field];
  }
  return out;
}

// Confirm commits REAL calendar capacity (and can create a new customer
// profile), and previously ran under only the general 1,500-request limit —
// enough for one IP to hoard many days of caps across the 90-day horizon.
// A household books a visit or two; 6/min absorbs double-submits and
// back-and-forth, 20/day bounds hoarding from a single IP. (Signed slot
// offers + per-day caps bound the damage further; a distributed attacker is
// out of scope for an IP limiter.) Mirrors captureIntentLimiter's style.
const bookingConfirmLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many booking attempts — please wait a minute and try again.' },
});
const bookingConfirmDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many booking attempts today — call (941) 297-5749 and a real person will help right away.' },
});

// POST /api/booking/confirm — thin HTTP adapter over createSelfBooking. The
// selfBooking gate lives here (a caller concern); the service is gate-agnostic.
router.post('/confirm', bookingConfirmLimiter, bookingConfirmDailyLimiter, async (req, res, next) => {
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('selfBooking')) {
      return res.status(503).json({ error: 'Self-scheduling coming soon' });
    }
    // Customers-only gate (GATE_BOOKING_CUSTOMERS_ONLY): an optional portal
    // bearer proves "current customer". Resolved server-side and passed
    // AFTER the spread so the body can never forge it; absent/invalid
    // headers just resolve to null and the gate inside createSelfBooking
    // decides what that means.
    const { resolveBearerCustomer } = require('../middleware/auth');
    const authedCustomer = isEnabled('bookingCustomersOnly') ? await resolveBearerCustomer(req) : null;
    // A PRESENTED-but-expired access token gets authenticateCore's
    // refreshable 401 instead of the customers-only refusal: 15-minute
    // tokens routinely expire while a customer picks a slot, and the api
    // client's fetchRaw path refreshes + retries on exactly this shape.
    // Only the resolver stamps bearerTokenExpired, so absent/garbage
    // headers still fall through to the gate refusal below.
    if (!authedCustomer && req.bearerTokenExpired) {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    const result = await createSelfBooking({
      ...req.body,
      referrer_url: req.body?.referrer_url || req.get('referer') || null,
      // Server-resolved gates — set AFTER the spread so a client can't forge them.
      payAtVisit: isEnabled('bookingPayAtVisit'),
      customersOnly: isEnabled('bookingCustomersOnly'),
      // The resolved ROW (not just the id): createSelfBooking verifies the
      // submitted service address against the account's properties before
      // binding the booking, so it needs the bearer's customer record.
      authedCustomer: authedCustomer || null,
      // INTERNAL-ONLY option (reservice-public.js) — pinned null after the
      // spread so a crafted body can neither mint itself a free is_callback
      // visit nor skip the signed-offer gate.
      callbackVisit: null,
    });
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        // The documented conflict code (ADDRESS_UNVERIFIED and the slot
        // races) so clients can tell this 409 from the others.
        ...(result.code ? { code: result.code } : {}),
        // Customers-only refusal carries its forward action (the quote
        // wizard) so the client never renders a dead end.
        ...(result.customersOnly ? { customersOnly: true, quoteUrl: result.quoteUrl } : {}),
      });
    }
    // Sanitize HERE, not inside createSelfBooking — the service returns the
    // full row for internal callers; the public response gets the safe shape
    // (covers BOTH the fresh-booking body and the double-submit replay body).
    return res.json({ ...result.body, booking: toPublicBookingShape(result.body.booking) });
  } catch (err) {
    logger.error('[booking:confirm] failed:', err);
    next(err);
  }
});

// Tight per-IP limiter: an intent row becomes send-eligible (the recovery cron
// treats it as transactional consent), so the public endpoint must not be usable
// to seed bulk outbound sends to arbitrary recipients.
// Two per-IP layers — a real funnel only captures a handful of times per session,
// so these are generous for genuine use but bound bulk abuse (the rows become
// send-eligible). A short burst cap + an hourly ceiling. (Full recipient-binding
// would need a Turnstile/OTP challenge — a deferred product decision.)
const captureIntentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, skipped: 'rate_limited' },
});
const captureIntentHourlyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, skipped: 'rate_limited' },
});

// Estimate-originated booking-link sources NOT covered by isOneTimeBookingSource
// that the recovery lane must still skip (one-time semantics; handled by the
// estimate follow-up lane). admin-manual-booking-resend = admin estimate resend.
const RECOVERY_SKIP_SOURCES = new Set(['admin-manual-booking-resend']);

function customerContactMatchesCapture(customer, { submittedPhone, submittedEmail } = {}) {
  if (!customer) return false;
  const custPhone10 = normalizeUsPhoneLast10(customer.phone);
  const subPhone10 = normalizeUsPhoneLast10(submittedPhone);
  if (!custPhone10 || !subPhone10 || custPhone10 !== subPhone10) return false;
  const subEmail = String(submittedEmail || '').trim().toLowerCase();
  if (subEmail) {
    const custEmail = String(customer.email || '').trim().toLowerCase();
    if (!custEmail || subEmail !== custEmail) return false;
  }
  return true;
}

function bearerCustomerEligibleForBareRecovery(customer, { submittedPhone, submittedEmail } = {}) {
  if (!customer || customer.deleted_at || customer.active === false) return false;
  if (PRE_CUSTOMER_PIPELINE_STAGES.has(String(customer.pipeline_stage || ''))) return false;
  return customerContactMatchesCapture(customer, { submittedPhone, submittedEmail });
}

async function handoffDraftDisallowsRecovery(handoffId, { submittedPhone, submittedEmail } = {}) {
  try {
    const draft = await db('estimates').where({ id: handoffId }).first(
      'id', 'customer_id', 'source', 'status', 'archived_at', 'expires_at',
      'customer_phone', 'customer_email', 'estimate_data',
    );
    if (!draft) return { disallowed: true, draftIneligible: true };
    const hasDraftMeta = draft.source !== undefined || draft.status !== undefined
      || draft.archived_at !== undefined || draft.expires_at !== undefined;
    const { wizardDraftSelfServeBookable } = require('../services/booking-pay-at-visit');
    const expired = Boolean(draft.expires_at && new Date(draft.expires_at) <= new Date());
    if (hasDraftMeta && (expired || !wizardDraftSelfServeBookable(draft))) {
      return { disallowed: true, draftIneligible: true };
    }
    const linkedCustomer = draft.customer_id
      ? await db('customers').where({ id: draft.customer_id }).first('phone', 'email')
      : null;
    if (draft.customer_phone === undefined && linkedCustomer?.phone === undefined) {
      return { disallowed: false, draftIneligible: false };
    }
    const contact = {
      phone: draft.customer_phone || linkedCustomer?.phone,
      email: draft.customer_email || linkedCustomer?.email,
    };
    if (!customerContactMatchesCapture(contact, { submittedPhone, submittedEmail })) {
      return { disallowed: true, draftIneligible: false };
    }
    return { disallowed: false, draftIneligible: false };
  } catch (err) {
    logger.warn(`[booking:capture-intent] draft eligibility check failed — staging suppressed: ${err.message}`);
    return { disallowed: true, draftIneligible: false };
  }
}

// When GATE_BOOKING_CUSTOMERS_ONLY is enabled without an estimate handoff,
// bare /capture-intent requests require both an active, established portal
// customer bearer AND submitted phone/email matching that verified customer.
async function bareCustomersOnlyCaptureState(req, isEnabled, { submittedPhone, submittedEmail } = {}) {
  if (!isEnabled('bookingCustomersOnly')) return { suppressed: false, bearerCustomerId: null };
  try {
    const { resolveBearerCustomer } = require('../middleware/auth');
    const customer = await resolveBearerCustomer(req);
    if (!customer) return { suppressed: true, bearerCustomerId: null };
    return {
      suppressed: !bearerCustomerEligibleForBareRecovery(customer, { submittedPhone, submittedEmail }),
      bearerCustomerId: customer.id,
    };
  } catch (err) {
    logger.warn(`[booking:capture-intent] bearer check failed — staging suppressed: ${err.message}`);
    return { suppressed: true, bearerCustomerId: null };
  }
}

// Suppress recovery SMS/email staging while GATE_BOOKING_CUSTOMERS_ONLY is on
// for (a) established or contact-mismatched/ineligible quote-wizard drafts and
// (b) bare captures lacking an active established customer bearer + matching contact.
async function resolveCaptureIntentSuppression(req, { isEnabled, handoffVerified, handoffId, submittedPhone, submittedEmail }) {
  if (!isEnabled('bookingCustomersOnly')) return { suppressed: false, bearerCustomerId: null };
  if (handoffVerified) {
    let linked = false;
    try {
      linked = await establishedContactLinkedDraft(db, handoffId);
    } catch (linkErr) {
      logger.warn(`[booking:capture-intent] contact-link check failed — staging suppressed: ${linkErr.message}`);
      linked = true;
    }
    if (linked) {
      await suppressRecoveryIntents(db, { pricingEstimateId: handoffId }).catch((supErr) => {
        logger.warn(`[booking:capture-intent] recovery-intent suppression failed: ${supErr.code || supErr.name || 'error'}`);
      });
      return { suppressed: true, bearerCustomerId: null, handoffContactMismatch: false };
    }
    const { disallowed, draftIneligible } = await handoffDraftDisallowsRecovery(handoffId, { submittedPhone, submittedEmail });
    if (draftIneligible) {
      await suppressRecoveryIntents(db, { pricingEstimateId: handoffId }).catch((supErr) => {
        logger.warn(`[booking:capture-intent] recovery-intent suppression failed: ${supErr.code || supErr.name || 'error'}`);
      });
    }
    return { suppressed: disallowed, bearerCustomerId: null, handoffContactMismatch: disallowed && !draftIneligible };
  }
  const bareState = await bareCustomersOnlyCaptureState(req, isEnabled, { submittedPhone, submittedEmail });
  return { ...bareState, handoffContactMismatch: false };
}

async function lockHandoffSession(trx, pricingEstimateId, sessionId) {
  if (!pricingEstimateId || !sessionId) return;
  await trx.raw(
    "SELECT pg_advisory_xact_lock(hashtext('booking-handoff-session'), hashtext(?::text))",
    [`${pricingEstimateId}:${sessionId}`],
  );
}

function scopeIntentWatermarkFilter(q, { sessionId, bearerCustomerId, pricingEstimateId }) {
  if (bearerCustomerId) return q.where({ session_id: sessionId, customer_id: bearerCustomerId });
  return q.where({ session_id: sessionId, pricing_estimate_id: pricingEstimateId });
}

async function hasNewerSessionIntent(conn, { sessionId, bearerCustomerId, pricingEstimateId, clientTs }) {
  if (!sessionId || clientTs == null || (!bearerCustomerId && !pricingEstimateId)) return false;
  const q = scopeIntentWatermarkFilter(
    conn('booking_intents').whereNull('converted_at').where('capture_client_ts', '>', clientTs),
    { sessionId, bearerCustomerId, pricingEstimateId },
  );
  return Boolean(await q.first('id'));
}

async function retireSupersededSessionIntent(trx, {
  sessionId, bearerCustomerId = null, pricingEstimateId = null, clientTs, watermarkRow = null,
}) {
  if (!sessionId || (!bearerCustomerId && !pricingEstimateId)) return { stale: false };
  const scope = { sessionId, bearerCustomerId, pricingEstimateId };
  if (await hasNewerSessionIntent(trx, { ...scope, clientTs })) return { stale: true };
  const tsPayload = clientTs != null ? { capture_client_ts: clientTs } : {};
  const retireQ = scopeIntentWatermarkFilter(
    trx('booking_intents').where({ suppressed: false }).whereNull('converted_at'),
    scope,
  );
  if (clientTs != null) {
    retireQ.where((sub) => sub.whereNull('capture_client_ts').orWhere('capture_client_ts', '<=', clientTs));
  }
  const retired = await retireQ.update({ suppressed: true, ...tsPayload, updated_at: trx.fn.now() });
  if (retired === 0 && clientTs != null) {
    const bumpQ = scopeIntentWatermarkFilter(
      trx('booking_intents').where({ suppressed: true }).whereNull('converted_at')
        .where((sub) => sub.whereNull('capture_client_ts').orWhere('capture_client_ts', '<=', clientTs)),
      scope,
    );
    const bumped = await bumpQ.update({ ...tsPayload, updated_at: trx.fn.now() });
    if (bumped === 0 && watermarkRow) {
      await trx('booking_intents').insert({ ...watermarkRow, suppressed: true });
    }
  }
  return { stale: false };
}

async function applyHandoffSessionWatermark(conn, {
  handoffVerified, linkedEstablished, sessionId, pricingEstimateId, clientTs,
}) {
  if (!handoffVerified || !pricingEstimateId || !sessionId) return { stale: false };
  if (linkedEstablished) {
    return retireSupersededSessionIntent(conn, { sessionId, pricingEstimateId, clientTs });
  }
  if (await hasNewerSessionIntent(conn, { sessionId, pricingEstimateId, clientTs })) {
    return { stale: true };
  }
  return { stale: false };
}

async function lockCustomerOwnerInTx(trx, initialCandidateId, resolveCustomerId) {
  await lockCustomerComms(trx, initialCandidateId);
  const heldKeys = new Set([String(initialCandidateId)]);
  let ownerId = await resolveCustomerId();
  for (let hop = 0; ownerId && !heldKeys.has(String(ownerId)); hop += 1) {
    if (hop >= 4) {
      // Degenerate ping-pong backstop: fail closed like a lookup
      // error rather than writing under an unheld owner.
      throw new Error('customer owner still moving under the comms fence (merge-undo churn)');
    }
    await lockCustomerComms(trx, ownerId);
    heldKeys.add(String(ownerId));
    ownerId = await resolveCustomerId();
  }
  return ownerId;
}

async function writeNonBearerIntent({
  handoffVerified, linkedEstablished, handoffId, sessionId, clientTs,
  row, resolveCustomerId, resolveOpenIntent, writeIntent,
}) {
  const serializeHandoff = Boolean(handoffVerified && handoffId && sessionId);
  const candidateId = serializeHandoff ? null : await resolveCustomerId();
  if (!serializeHandoff && !candidateId) {
    row.customer_id = null;
    return writeIntent(db, await resolveOpenIntent(db));
  }
  return db.transaction(async (trx) => {
    if (serializeHandoff) await lockHandoffSession(trx, handoffId, sessionId);
    const firstOwner = serializeHandoff ? await resolveCustomerId() : candidateId;
    const ownerId = firstOwner ? await lockCustomerOwnerInTx(trx, firstOwner, resolveCustomerId) : null;
    const wm = await applyHandoffSessionWatermark(trx, {
      handoffVerified, linkedEstablished, sessionId, pricingEstimateId: handoffId, clientTs,
    });
    if (wm.stale) return { ok: true, stale: true };
    row.customer_id = ownerId;
    return writeIntent(trx, await resolveOpenIntent(trx));
  });
}

async function writeBearerSerializedIntent({
  trx, bearerCustomerId, sessionId, clientTs, submittedPhone, submittedEmail,
  row, initialSuppressed, findOpenIntent, writeIntent,
}) {
  await lockCustomerComms(trx, bearerCustomerId);
  const freshCustomer = await trx('customers')
    .where({ id: bearerCustomerId })
    .whereNull('deleted_at')
    .first('id', 'active', 'pipeline_stage', 'phone', 'email');
  const finalSuppressed = freshCustomer
    ? !bearerCustomerEligibleForBareRecovery(freshCustomer, { submittedPhone, submittedEmail })
    : true;
  if (!(finalSuppressed || initialSuppressed)) {
    if (await hasNewerSessionIntent(trx, { sessionId, bearerCustomerId, clientTs })) {
      return { ok: true, stale: true };
    }
  } else {
    const { stale } = await retireSupersededSessionIntent(trx, {
      sessionId, bearerCustomerId, clientTs,
    });
    if (stale) return { ok: true, stale: true };
  }
  const writeRow = { ...row, customer_id: bearerCustomerId };
  if (finalSuppressed || initialSuppressed) writeRow.suppressed = true;
  else delete writeRow.suppressed;
  return writeIntent(
    trx,
    await findOpenIntent(trx, Boolean(writeRow.suppressed), bearerCustomerId),
    writeRow,
    bearerCustomerId,
  );
}

// POST /api/booking/capture-intent — partial capture of a high-intent /book
// visitor (entered contact + picked a slot, hasn't confirmed yet) so the
// abandoned-booking recovery cron can follow up if they never finish. One OPEN
// intent per phone (refreshed, not duplicated); booked phones are skipped.
// Fire-and-forget: never returns a funnel-blocking error.
router.post('/capture-intent', captureIntentLimiter, captureIntentHourlyLimiter, async (req, res) => {
  // ONE constant response for every accepted request (Codex r5 P0): the
  // client is fire-and-forget and reads no body, and any variation — skipped
  // reason, created vs updated, intent_id, suppressed vs ordinary row, lookup
  // error — would be an oracle for whether a contact belongs to a customer
  // (or has a recent booking). The reason is logged server-side only. Only the
  // request-shape 400 below differs; it depends on nothing but the request.
  const accepted = (reason) => {
    logger.debug(`[booking:capture-intent] ${reason}`);
    return res.json({ ok: true });
  };
  try {
    const { isEnabled } = require('../config/feature-gates');
    if (!isEnabled('selfBooking')) return accepted('gate');

    const b = req.body || {};

    // Proof the caller went through the real booking funnel: a token minted in the
    // availability response (the funnel always fetches availability before the
    // contact step), bound to the requesting IP. Without it this public,
    // send-eligible endpoint could be used to seed recovery SMS/email to arbitrary
    // recipients. Fail closed — no/invalid token, no send-eligible row.
    if (!verifyCaptureToken(b.capture_token, captureIpKey(req))) {
      return accepted('unverified');
    }

    // One-time / estimate-originated booking links are recovered by the estimate
    // deposit-abandonment lane (services/estimate-follow-up.js), not here —
    // capturing them would double-nudge AND a recovery link carrying source
    // 'booking_recovery' would drop the one-time semantics, letting
    // createSelfBooking seed a recurring series for a one-off visit. Skips the
    // shared one-time sources PLUS the admin one-time estimate-resend link, which
    // isn't in that helper (this is a recovery-lane guard only — it does not
    // change createSelfBooking's recurring decision for those sources).
    if (isOneTimeBookingSource(b.source) || RECOVERY_SKIP_SOURCES.has(String(b.source || '').trim())) {
      return require('../services/quote-tool-text').bookingStarted(b).then(() => accepted('estimate_source'));
    }

    const nc = b.new_customer || b;
    const phoneDigits = String(nc.phone || b.phone || '').replace(/\D/g, '');
    if (phoneDigits.length < 10) return res.status(400).json({ error: 'valid phone required' });
    const ten = phoneDigits.slice(-10);

    // A visitor who filed a "can't find a time" request asked the office to
    // reach out — never stage an abandoned-booking recovery row (an automated
    // text/email) for the same phone afterwards. Gate-off: untouched.
    if (bookPreferredTimeLive()) {
      try {
        // Session too: a visitor who filed under one phone and then retyped another
        // in the same funnel session is still the person who asked for a call back.
        const captureSession = String(b.session_id == null ? '' : b.session_id).trim().slice(0, 80) || null;
        if (await hasRecentPreferredTimeRequest(db, ten, { sessionId: captureSession })) return accepted('preferred_time_request');
      } catch (ptErr) {
        // Fail closed: a lookup error must not risk an automated send.
        logger.warn(`[booking:capture-intent] preferred-time check failed — skipping capture: ${ptErr.message}`);
        return accepted('lookup_failed');
      }
    }

    const str = (v, n) => { const s = (v == null ? '' : String(v)).trim(); return s ? s.slice(0, n) : null; };
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const sessionId = str(b.session_id, 80);
    // Client capture time — used to reject a stale (out-of-order / slow keepalive)
    // capture from overwriting a newer one for the same session.
    const clientTs = Number.isFinite(Number(b.capture_client_ts)) ? Math.floor(Number(b.capture_client_ts)) : null;
    // Quote→book handoff: persist the pricing estimate reference so the recovery
    // /book link re-carries it and a recovered booking still prices from that
    // exact quote (pay-at-visit). VERIFY the HMAC before storing — this is a
    // public endpoint and recovery re-sends whatever is stored here, so never
    // persist an id the caller couldn't prove was minted by us. Absent or
    // unverified → nulls, so a fresh capture without the params clears a stale
    // handoff instead of letting it ride along with a newer non-quote intent.
    const { verifyEstimateHandoffToken: verifyHandoff } = require('../utils/estimate-handoff-token');
    const handoffId = str(b.pricing_estimate_id, 80);
    const handoffToken = str(b.estimate_token, 200);
    const handoffVerified = !!(handoffId && handoffToken && verifyHandoff(handoffId, handoffToken));
    // A wizard handoff whose draft is contact-linked to a customer whose ACCOUNT
    // holds an ESTABLISHED row can never book without the portal OTP (see
    // assertContactLinkedHandoffProvisional; one shared classifier), so it must
    // never stage a send-eligible recovery row: the recovery cron would
    // text/email the real customer for a booking an anonymous quoter started
    // with their contact. The capture is handled EXACTLY like any other one —
    // same validation, same revalidation, same response — except the row it
    // writes is born suppressed (and any intent already staged for this draft
    // is retired), so the response is no oracle for "is this contact a
    // customer" (Codex r3 P2). A lookup error fails closed the same way
    // (suppressed row, ordinary response). Gate off: the flow still books, so
    // recovery is untouched.
    const { suppressed: linkedEstablished, bearerCustomerId, handoffContactMismatch } = await resolveCaptureIntentSuppression(req, {
      isEnabled,
      handoffVerified,
      handoffId,
      submittedPhone: nc.phone || b.phone,
      submittedEmail: nc.email || b.email,
    });
    const row = {
      pricing_estimate_id: handoffVerified ? handoffId : null,
      pricing_estimate_token: handoffVerified ? handoffToken : null,
      session_id: sessionId,
      capture_client_ts: clientTs,
      phone: phoneDigits,
      first_name: str(nc.first_name, 120),
      last_name: str(nc.last_name, 120),
      email: str(nc.email, 200),
      // booking_intents has no unit column — keep the unit inline so the
      // recovery link/prefill still carries it.
      address_line1: str(
        [nc.address_line1, normalizeUnitLine(nc.address_line2)].filter(Boolean).join(', ') || b.address,
        250
      ),
      city: str(nc.city, 120),
      state: str(nc.state, 40),
      zip: str(nc.zip, 20),
      lat: num(nc.lat),
      lng: num(nc.lng),
      // Allowlisted only — this value feeds the recovery link/SMS prefill, so
      // an unrecognized client string stays out (null, not an echo).
      service_type: canonicalBookingServiceLabel(b.service_id)
        || canonicalBookingServiceLabel(b.service_type)
        || canonicalBookingServiceLabel(b.quoted_service_label)
        || null,
      service_id: str(b.service_id, 60),
      slot_date: b.slot_date ? String(b.slot_date).split('T')[0].slice(0, 10) : null,
      slot_start: str(b.slot_start, 10),
      slot_end: str(b.slot_end, 10),
      source: str(b.source, 60),
      attribution: b.attribution ? JSON.stringify(attributionWithSourceEvidence(b.attribution)) : null,
      last_activity_at: db.fn.now(),
      updated_at: db.fn.now(),
      ...(linkedEstablished ? { suppressed: true } : {}),
    };

    const tenMatch = (q) => q.whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten]);

    const retireEarlySuppression = async (trx) => {
      if (bearerCustomerId) await lockCustomerComms(trx, bearerCustomerId);
      else await lockHandoffSession(trx, handoffId, sessionId);
      const watermarkRow = bearerCustomerId ? { ...row, customer_id: bearerCustomerId, suppressed: true } : row;
      await retireSupersededSessionIntent(trx, {
        sessionId,
        bearerCustomerId,
        pricingEstimateId: handoffVerified ? handoffId : null,
        clientTs,
        watermarkRow,
      });
    };

    const finishEarly = async (reason) => {
      if (linkedEstablished && sessionId && (bearerCustomerId || (handoffVerified && handoffId && handoffContactMismatch))) {
        await db.transaction(retireEarlySuppression).catch((retErr) => {
          logger.warn(`[booking:capture-intent] early-exit retire failed: ${retErr.message}`);
        });
      }
      return accepted(reason);
    };

    // Already booked → nothing to recover. Check BOTH a recently-converted intent
    // AND a recent self_booked_appointment for the phone: a fire-and-forget
    // capture fired on the Confirm click can land AFTER /booking/confirm committed
    // and marked intents converted, so a phone with a fresh booking but no prior
    // intent would otherwise mint a new open row and get a "spot isn't reserved
    // yet" nudge for a booking that already succeeded.
    const booked = await tenMatch(db('booking_intents').whereNotNull('converted_at')
      .where('converted_at', '>', new Date(Date.now() - 24 * 3600000))).first('id');
    if (booked) return finishEarly('already_booked');
    const recentBooking = await db('self_booked_appointments as sba')
      .leftJoin('customers as c', 'sba.customer_id', 'c.id')
      .whereRaw("RIGHT(regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g'), 10) = ?", [ten])
      .where('sba.created_at', '>', new Date(Date.now() - 6 * 3600000))
      .whereNot('sba.status', 'cancelled')
      .first('sba.id');
    if (recentBooking) return finishEarly('already_booked');

    // Revalidate the SUBMITTED booking context server-side. The IP-bound token
    // proves the caller fetched availability, but not for THIS slot — so confirm
    // the posted slot is a real, currently-offered opening for the resolved coords
    // before making the row send-eligible. Combined with the token + per-IP
    // limiter, this stops a single availability fetch from seeding recovery sends
    // to arbitrary phones without a genuine bookable slot. Fail closed.
    try {
      const { lat, lng } = await resolveBookingCoords({ lat: row.lat, lng: row.lng, address: row.address_line1, city: row.city });
      if (!lat || !lng || !row.slot_date || !row.slot_start) {
        return finishEarly('unverified_slot');
      }
      const cfg = (await db('booking_config').first()) || {};
      // Codex r5 P2 #5 — thread the same funnel identity /availability
      // resolved (same fallback order as row.service_type's own
      // canonicalBookingServiceLabel chain just above), so the revalidation's
      // expected-minutes credit (packedBounds' padding term) and travel-gap
      // predicate match what was actually offered instead of degrading to
      // the no-credit legacy gap for every capture-intent revalidation.
      const serviceKey = normalizeBookingServiceKey(b.service_id)
        || normalizeBookingServiceKey(b.service_type)
        || normalizeBookingServiceKey(b.quoted_service_label);
      // The /book funnel's own builder (buildFunnelAvailability): a slot the
      // notice window would now refuse must not be treated as still offered,
      // and this re-checks a slot /availability or /find-slots already
      // offered, so it must use the SAME capacityPlacement value those used
      // (offer/commit parity). This route never redeems a slot_sig itself
      // (capture-intent only stages a recovery row), so the mismatch protection
      // here is offer/commit parity, not the signed policy tag.
      const avail = await buildFunnelAvailability({
        lat, lng,
        duration: cfg.slot_duration_minutes || 60,
        rangeFrom: row.slot_date, rangeTo: row.slot_date,
        config: cfg, today: new Date(), expandOpenDays: true,
        serviceKey, estimateId: handoffId,
        // Same online-booking arrival grace as /availability + /find-slots —
        // or a genuinely still-offered graced slot would revalidate as gone.
        bookArrivalGrace: true,
      });
      const day = (avail.days || []).find((d) => String(d.date).slice(0, 10) === row.slot_date);
      const offered = !!day && Array.isArray(day.slots)
        && day.slots.some((s) => String(s.start_time).slice(0, 5) === String(row.slot_start).slice(0, 5));
      if (!offered) return finishEarly('slot_unavailable');
      row.lat = lat;
      row.lng = lng;
    } catch (e) {
      logger.warn(`[booking:capture-intent] slot revalidation failed: ${e.message}`);
      return finishEarly('unverified');
    }

    // Resolve an existing customer by phone so a recovery send to a known customer
    // honors THEIR notification prefs (opt-out) via the customer-consent path,
    // instead of falling through to lead transactional consent (which would let an
    // opted-out customer still get the recovery SMS). Best-effort; new prospects
    // simply resolve to null.
    const resolveCustomerId = async () => {
      const { findCustomerByPhone } = require('../services/lead-from-extraction');
      const match = await findCustomerByPhone(phoneDigits);
      return (match && match.id) ? match.id : null;
    };
    // Refresh the existing OPEN intent, keyed by session_id when the client sends
    // one — so a corrected phone (after a mistyped first attempt) updates the SAME
    // row instead of orphaning the wrong number as its own recovery-eligible
    // intent. Fall back to the phone match for older clients with no session id.
    const resolveOpenIntent = async (conn, suppressedFlag = linkedEstablished, scopedCustomerId = null) => {
      let found = null;
      if (sessionId) {
        const sq = conn('booking_intents').where({ session_id: sessionId })
          .whereNull('converted_at').where('suppressed', suppressedFlag);
        if (scopedCustomerId) sq.where({ customer_id: scopedCustomerId });
        found = await sq.orderBy('captured_at', 'desc').first('id');
      }
      if (!found) {
        const pq = scopedCustomerId
          ? tenMatch(conn('booking_intents').whereNull('converted_at').where('suppressed', suppressedFlag).where({ customer_id: scopedCustomerId }))
          : tenMatch(conn('booking_intents').whereNull('converted_at').where('suppressed', linkedEstablished));
        found = await pq.orderBy('captured_at', 'desc').first('id');
      }
      return found;
    };
    const writeIntent = async (conn, open, targetRow = row, scopedCustomerId = null) => {
      if (open) {
        // Guard against a stale capture overwriting corrected contact: only apply if
        // this request's client timestamp is >= the stored one (or either is absent).
        const upd = conn('booking_intents').where({ id: open.id });
        if (scopedCustomerId) upd.where({ customer_id: scopedCustomerId });
        if (clientTs != null) upd.where((q) => q.whereNull('capture_client_ts').orWhere('capture_client_ts', '<=', clientTs));
        const affected = await upd.update(targetRow);
        return { ok: true, intent_id: open.id, updated: affected === 1, stale: affected === 0 };
      }
      const [created] = await conn('booking_intents').insert(targetRow).returning('id');
      return { ok: true, intent_id: created?.id || created, created: true };
    };
    // Customer-linked captures serialize against an in-flight customer-merge
    // UNDO probing this customer's email-bound rows (customer-dedupe.js
    // revertMerge email guard): this write UPDATES an existing intent in
    // place (customer_id untouched), so neither the FK nor the undo's row
    // locks fence it — both sides take the same per-customer advisory lock,
    // like the template-run executor's insert path. Key derivation + the
    // lock-order contract are centralized in utils/customer-comms-lock.js.
    //
    // LOCK ORDER: the customer id IS the lock key, so it must be resolved
    // once to pick the key — and then RE-RESOLVED under the lock, because
    // that first read may predate an undo that holds the lock. Resolving
    // once and writing after the wait is exactly the race this closes: the
    // write would land on the pre-undo owner AFTER the undo committed,
    // where its probe could never see it. The re-resolve under the lock
    // yields the post-undo owner; if it differs we lock that id too, then
    // LOOP to a fixpoint (r44): each new-owner acquire can itself wait out
    // ANOTHER undo, so the write only lands once the resolved owner is one
    // whose key this trx already holds — a held owner cannot be mid-undo.
    // Anonymous
    // captures (no customer match) skip the lock: the undo's probes only
    // match customer-linked rows. Open-intent resolution moved under the
    // lock with it — it is recipient state too.
    let result;
    try {
      if (bearerCustomerId) {
        result = await db.transaction((trx) => writeBearerSerializedIntent({
          trx,
          bearerCustomerId,
          sessionId,
          clientTs,
          submittedPhone: nc.phone || b.phone,
          submittedEmail: nc.email || b.email,
          row,
          initialSuppressed: linkedEstablished,
          findOpenIntent: resolveOpenIntent,
          writeIntent,
        }));
      } else {
        result = await writeNonBearerIntent({
          handoffVerified,
          linkedEstablished,
          handoffId,
          sessionId,
          clientTs,
          row,
          resolveCustomerId,
          resolveOpenIntent,
          writeIntent,
        });
      }
    } catch (e) {
      // FAIL CLOSED on a lookup ERROR (vs a clean no-match): leaving customer_id
      // null would treat an existing OPTED-OUT customer as a lead and bypass their
      // opt-out on the recovery send. A transient blip → skip this capture.
      logger.warn(`[booking:capture-intent] customer lookup failed — skipping capture: ${e.message}`);
      return accepted('lookup_failed');
    }
    return accepted(result.stale ? 'stale' : (result.created ? 'created' : 'updated'));
  } catch (err) {
    logger.error(`[booking:capture-intent] failed: ${err.message}`);
    return accepted('error'); // fire-and-forget — never block the funnel
  }
});

// GET /api/booking/embed-snippet?source=xyz — returns copy-paste iframe HTML
router.get('/embed-snippet', (req, res) => {
  const source = (req.query.source || 'site').replace(/[^a-z0-9_-]/gi, '');
  const baseUrl = process.env.PUBLIC_URL || 'https://portal.wavespestcontrol.com';
  const iframeSrc = `${baseUrl}/book?source=${encodeURIComponent(source)}`;
  const snippet = `<!-- Waves Pest Control — Online Booking Embed -->
<iframe
  src="${iframeSrc}"
  title="Book Waves Pest Control"
  style="width:100%; min-height:760px; border:0; border-radius:12px; box-shadow:0 4px 16px rgba(0,0,0,0.08);"
  loading="lazy"
  referrerpolicy="no-referrer-when-downgrade"
  allow="clipboard-write"
></iframe>
<script>
  // Auto-resize the iframe to its content (optional)
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'waves-book-resize' && typeof e.data.height === 'number') {
      var f = document.querySelector('iframe[src*="' + ${JSON.stringify(baseUrl)} + '"]');
      if (f) f.style.height = e.data.height + 'px';
    }
  });
</script>`;
  res.json({ source, url: iframeSrc, snippet });
});

// Dark gate + token-route privacy headers for POST /api/booking/preferred-time.
// server/index.js mounts this ABOVE the global cors(), the global /api/ limiter
// and the shared body parsers (like the other dark public routes), so while the
// gate is off every method gets the generic unknown-route 404 — no CORS 204, no
// limiter 429, no body parse 400/413 — and every response (404, 429, 400,
// success) carries no-store / noindex / no-referrer. The route below re-runs it
// as its own first layer.
const preferredTimePreParserGuard = [
  noStore,
  (req, res, next) => {
    if (!bookPreferredTimeLive()) return res.status(404).json(require('../middleware/errors').notFoundBody(req));
    return next();
  },
];

// Per-IP limiters for the preferred-time request (an internal lead + one
// admin bell per new phone). Generous for a real visitor, tight against bulk
// office-inbox spam. Same shape as capture-intent's.
const preferredTimeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: unauthenticatedAuthLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again in a minute.' },
});
const preferredTimeHourlyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  keyGenerator: unauthenticatedAuthLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' },
});

// POST /api/booking/preferred-time — the /book "Can't find a time?" form
// (GATE_BOOK_PREFERRED_TIME, dark). Files ONE internal lead the office answers
// by hand and rings the admin bell; it sends NOTHING to the customer (no SMS,
// no email) and retires any open abandoned-booking intent for the phone so the
// recovery worker can't text them either. Gate off = the generic 404 before
// the limiter. Proof-of-funnel: the same IP-bound token /availability mints
// for capture-intent (the funnel always fetches availability first).
router.post('/preferred-time', ...preferredTimePreParserGuard, preferredTimeLimiter, preferredTimeHourlyLimiter, async (req, res) => {
  try {
    const b = req.body || {};
    const parsed = validatePreferredTimeRequest(b);
    // Honeypot: pretend success, store nothing.
    if (parsed.honeypot) return res.json({ ok: true });
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    if (!verifyCaptureToken(b.capture_token, captureIpKey(req))) {
      return res.status(400).json({ error: 'session_expired' });
    }
    const serviceKey = normalizeBookingServiceKey(b.service_id)
      || normalizeBookingServiceKey(b.service_type)
      || null;
    const serviceLabel = canonicalBookingServiceLabel(b.service_id)
      || canonicalBookingServiceLabel(b.service_type)
      || null;
    await recordPreferredTimeRequest(db, parsed.value, { serviceLabel, serviceKey });
    return res.json({ ok: true });
  } catch (err) {
    logger.error(`[booking:preferred-time] failed: ${err.message}`);
    return res.status(500).json({ error: 'We could not save that. Please text us instead.' });
  }
});

// GET /api/booking/sources — aggregate by source (admin dashboard / intelligence bar)
router.get('/sources', adminAuthenticate, requireAdmin, async (req, res, next) => {
  try {
    const rawDays = req.query.days;
    const days = rawDays === undefined || rawDays === '' ? 30 : Number(rawDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return res.status(400).json({ error: 'days must be an integer between 1 and 365' });
    }
    const since = addETDaysAtWallClock(new Date(), -days);
    const rows = await db('self_booked_appointments')
      .where('created_at', '>=', since)
      .whereNot('status', 'cancelled')
      .select('source')
      .count('* as count')
      .groupBy('source')
      .orderBy('count', 'desc');
    res.json({ since: etDateString(since), sources: rows });
  } catch (err) { next(err); }
});

// Strict per-IP limiter for the confirmation-code lookup: legacy codes are
// 4 chars (~20 bits), so without a tight cap the endpoint is enumerable and
// each hit returns customer details. A genuine customer checks their own
// code a handful of times at most. Mirrors captureIntentLimiter's style.
const bookingStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many lookups — please try again later.' },
});

// GET /api/booking/status/:code — public (anyone holding a confirmation code).
// Selects the explicit allow-list, NOT the wildcard row: the attribution jsonb
// (click ids, referrer/landing URLs with handoff tokens) and referrer_url must
// never ride along on a public payload. Customer fields are trimmed to a
// friendly minimum (first name + city) — no client in the repo consumes this
// endpoint, so the full name and street address were pure PII exposure.
router.get('/status/:code', bookingStatusLimiter, async (req, res, next) => {
  try {
    const booking = await db('self_booked_appointments')
      .where('confirmation_code', req.params.code)
      .leftJoin('customers', 'self_booked_appointments.customer_id', 'customers.id')
      .select(
        ...PUBLIC_BOOKING_FIELDS.map((field) => `self_booked_appointments.${field}`),
        'customers.first_name', 'customers.city'
      )
      .first();

    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    res.json({ booking });
  } catch (err) { next(err); }
});

module.exports = router;
module.exports.preferredTimePreParserGuard = preferredTimePreParserGuard;
module.exports._internals = {
  readRainOutlook,
  bookingPlacementSource,
  assertContactLinkedHandoffProvisional,
  suppressRecoveryIntents,
  captureIpKey,
  isOneTimeBookingSource,
  // Codex round 2 P1 on PR #5231: the canonical reader reservice-public.js
  // and inspection-public.js pass through to buildBookingAvailability
  // (capacityPlacement) so their own createSelfBooking commits agree with
  // what they offered.
  bookInsertionOffersLive,
  bookArrivalGraceOffersLive,
  bookOfferPolicyLive,
  MAKE_ROOM_OFFER_POLICY,
  verifyBookingOfferAuth,
  maybeApplyBookingMakeRoom,
  maybeAddBookingMakeRoomSlot,
  stripMakeRoomFlag,
  bookingMakeRoomAdmit,
  bookingMakeRoomPlacement,
  bookingProspectiveService,
  bookingCapabilityRows,
  cleanBookingServiceLabel,
  canonicalBookingServiceLabel,
  BOOKING_FUNNEL_SERVICE_LABELS,
  addressMatchesCustomer,
  unitsConflict,
  stripInlineUnitFromLine,
  narrowCandidatesByUnit,
  submittedUnitConflictsWithCustomer,
  carriedVisitUnit,
  // Read-only engine surface reused by the voice agent's quoting tools so a
  // phoned-in availability check runs the exact same route-aware slot finder as
  // the web /book funnel (no duplicated scheduling logic).
  resolveBookingCoords,
  resolveOfferCoords,
  customerBookingLocation,
  buildBookingAvailability,
  buildFunnelAvailability,
  funnelServiceLines,
  availabilityForExistingCustomer,
  availabilityForPin,
  bookableOfferCustomer,
  storedBookingPin,
  bookingExpectedMinutes,
  loadBookingConfig,
  createSelfBooking,
  MAX_BOOKING_HORIZON_DAYS,
  mintCaptureToken,
  verifyCaptureToken,
  // Commit-time slot validation shared with the availability builder, the
  // CSPRNG confirmation-code generator, the public-coordinate rounding rule,
  // and the /status/:code enumeration limiter (exported for tests).
  bookingSlotWindow,
  resolveBookingDuration,
  resolveCallbackDuration,
  normalizeBookingServiceKey,
  slotBlockedByServicePolicy,
  bookingOfferLocationKey,
  idleMinutesAgainst,
  BOOKING_FUNNEL_SERVICE_DURATIONS,
  // Re-service rank profile primitives, exported for direct unit coverage.
  compareRankedSlots,
  curateSlots,
  reserviceAdjustedScore,
  reserviceCandidateOutranks,
  reserviceRankIsActive,
  reserviceStopsThatDay,
  isReserviceNearbySlot,
  curateReserviceStrip,
  applyReserviceProfile,
  businessDayHorizonEnd,
  NEARBY_DETOUR_MINUTES,
  withVoiceAreaCue,
  RESERVICE_EMPTY_DAY_PENALTY_MINUTES,
  RESERVICE_IDLE_WEIGHT,
  RESERVICE_LATENCY_BUSINESS_DAYS,
  validateBookingSlotGeometry,
  validateBookingSlotDate,
  generateConfirmationCode,
  roundPublicCoord,
  bookingStatusLimiter,
  // Public-response allow-list for self_booked_appointments rows (P1 guard:
  // the raw row carries the full attribution capture).
  PUBLIC_BOOKING_FIELDS,
  toPublicBookingShape,
  // Series-creator owner-move guard (Codex #4716 r3), shared by the
  // quarterly pest follow-up seeding and activateWizardSeries — exported
  // for direct unit coverage of the retry primitive itself.
  SeriesOwnerMovedError,
  lockAndVerifySeriesParentOwner,
  runSeriesTxWithOwnerRetry,
  applyRouteCheck,
  dedupeBestByStart,
  tagGracedCandidate,
};
