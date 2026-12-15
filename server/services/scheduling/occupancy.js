/**
 * Shared schedule-occupancy check — the single source of truth for
 * "does this date + time window clash with anything already on the calendar",
 * REGARDLESS of technician_id.
 *
 * Why tech-blind (the DEFAULT): Waves ran exactly ONE active field
 * technician, so any time overlap between visits is a real-world clash
 * whether the rows carry a technician_id, carry different ones, or carry none
 * (AI-assistant zone-engine confirms, rebooker series-conflict unassigns, and
 * admin unassigned creates all write technician_id-NULL rows that the per-tech
 * conflict checks used to sail past).
 *
 * Second technician (GATE_MULTI_TECH_CONFIRM, dark, owner 2026-09-29): a
 * caller MAY pass `technicianId` to scope the probe to that technician's
 * route. With the gate on (techScopedConfirmActive(); owner 2026-10-30: it
 * no longer needs GATE_SCHEDULING_CAPACITY, so it works in hour mode and in
 * capacity mode alike), a row conflicts only when it carries the SAME
 * technician_id or NO technician_id: unassigned rows still block everyone,
 * exactly the predicate booking.js's offer-side occupancy mirror applies
 * (`row.technician_id == null || row.technician_id === slot.technician.id`),
 * so a slot offered on technician B's day is not refused at confirm because
 * technician A has an overlapping or nearby stop. No `technicianId` or gate
 * off: the tech-blind behavior above, byte for byte. Callers that
 * pass it (owner 2026-10-03: the /book commit, the public-reschedule probe,
 * admin-schedule.js create/series, the phone agent's commit, call follow-up
 * re-spacing, staff lead booking, and the completion follow-up dry-run;
 * also, through probeSlotOverlap, the office bulk edit, the Intelligence Bar
 * create/move tools and the create card's preview pin, the completion
 * follow-up write, and the new-caller booking; and the cancel-reseed probe
 * and the /book plan activation's seeded-follow-up sweep) do so
 * only where the row being saved already carries its technician. Moves too
 * (owner 2026-10-03, "Moves"): rebooker.js probeMoveConflicts passes the
 * technician the moved row is SAVED with (kept, or the destination of a
 * reassignment) for the single move, the series sweep/preview, the day-option
 * builder and the series disclosure check; a grouped-visit move that names a
 * technician, and the tech-out preview, opt out (`occupancyTechBlind`) and
 * stay tech-blind. Callers that never pass it (availability.js,
 * slot-reservation.js, visit-groups.js' own destination probe,
 * annual-prepay-renewals.js, auto-dispatch's all-day candidate read) are
 * unaffected by the gate. Concurrency is unchanged: every writer behind this
 * probe takes the date-wide rung-1 lock (`occupancy:<date>`, below) first, so
 * two confirms for DIFFERENT technicians — or one assigned and one unassigned
 * — still serialize per calendar date, and an unassigned row can never be
 * double-booked against an insert this probe could not see.
 *
 * Predicate provenance (kept in lockstep with the existing commit gates —
 * routes/booking.js createSelfBooking's conflictQuery, rebooker.js's
 * overlap checks, slot-reservation.js's applyWindowOverlapFilter):
 *   - Overlap:  window_start < :end  AND
 *               COALESCE(window_end, window_start + COALESCE(NULLIF(
 *                 estimated_duration_minutes, 0), 60) minutes) > :start
 *   - Single-date conflict checks count a customer-linked visit even if it retains
 *     its hold timestamp. An unclaimed estimate hold occupies time until database expiry.
 *   - Windowless rows (window_start IS NULL — converter/seeder placeholder
 *     rows): the SQL overlap predicate above evaluates NULL for them, so
 *     every existing gate ignores them. This module deliberately keeps that
 *     convention — placeholder rows must remain inert to conflicts.
 *   - Statuses: cancelled, skipped, no-show and rescheduled rows do not
 *     occupy time. This is the set createSelfBooking's commit gate uses (only live route stops occupy
 *     their windows, including completed same-day rows). Callers whose existing
 *     gates exclude more (rebooker excludes 'completed' too so a done
 *     morning visit never blocks an afternoon move) pass excludeStatuses to
 *     match their own commit semantics exactly — an offer/commit mismatch in
 *     either direction is how the /book 409 dead-end loop happened.
 *
 * NOTE: the estimate-slot surfaces (estimate-slot-availability.js +
 * slot-reservation.js) are verified correct and intentionally NOT refactored
 * onto this module — possible follow-up, not this lane.
 */
const { excludeHeld } = require('../visit-hold');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const defaultDb = require('../../models/db');
const { bookedVisitOrLiveHold } = require('./reservation-occupancy');
const { guardedCoordSelects } = require('./day-stops');
const {
  travelGapEnabled, travelGapConflicts, travelGapArrivalGraceMinutes, placementAllowsGrace,
} = require('./travel-gap');
const { multiTechConfirmLive } = require('../../config/feature-gates');
const { ensureCatalogLoaded, stopExpectedMinutesSync } = require('./expected-service-minutes');
const { loadRowRampMap, applyCandidateRampMinutes, rampFromMap } = require('./tech-ramp');
const { occupiedRows, allocationKey } = require('./visit-capacity');
const logger = require('../logger');
const { etParts, parseETDateTime, addETDays } = require('../../utils/datetime-et');
// Recruiting interview occupancy constants — mirrored from
// services/interview-slots.js (INTERVIEW_BLOCKING_STATUSES / SLOT_MINUTES /
// BUFFER_MINUTES) rather than required: interview-slots.js reads this
// module's occupiedRows, and a top-level require in both directions would
// leave one side's destructured import undefined. interview-slots.test.js
// pins these values against its own.
const INTERVIEW_BLOCKING_STATUSES = ['interview', 'offer'];
const INTERVIEW_SLOT_MINUTES = 30;
const INTERVIEW_BUFFER_MINUTES = 15;

const DEFAULT_DURATION_MINUTES = 60;

// Tech-aware confirm scope is active when the owner gate (GATE_MULTI_TECH_CONFIRM)
// is on, in hour mode and in capacity mode alike (owner 2026-10-30, "so techs
// can and will book the same hr": it no longer needs GATE_SCHEDULING_CAPACITY).
// Capacity mode ALSO scopes booking.js's offer mirror with the gate off (that
// is today's behavior, kept byte for byte); offer-side sites therefore scope
// on `capacityEnabled() || techScopedConfirmActive()` and every commit-side
// probe scopes on techScopedConfirmActive() alone, so an offered slot is
// always one a commit probe accepts when the gate is on.
function techScopedConfirmActive() {
  return multiTechConfirmLive();
}

// The offer-side predicate as SQL: a row counts when it is unassigned or on
// this technician's own route. `column` is qualified by the caller.
function applyTechScope(query, column, technicianId) {
  return query.where((q) => {
    q.whereNull(column).orWhere(column, technicianId);
  });
}

// ---- date-wide occupancy advisory lock (shared by every gate writer) -------
//
// findConflictingVisits is GLOBAL — all techs + unassigned + live holds — but
// the per-writer slot-reserve locks are keyed by TECH or ZONE. Two writers on
// the same date with different techs (or one assigned + one unassigned) take
// DIFFERENT locks, both pass this tech-blind check under READ COMMITTED, and
// both commit overlapping rows (the P1 this module's callers close). One key
// per calendar date, taken by EVERY writer that COMMITS behind this gate
// (rebooker single + series, availability.js zone-null confirm), serializes
// them so exactly one wins the window.
//
// Namespace note: reuses the 'slot-reserve' namespace the tech/zone locks
// already live in — pg_advisory_xact_lock(hashtext(ns), hashtext(key)) is a
// two-int lock, so the distinct `occupancy:<date>` KEY is a different lock
// from `<tech>:<date>` or `zone:<id>:<date>`; sharing the namespace string
// just keeps the family together, it does not make them collide.
//
// ============================ ORDERING CONTRACT ============================
//
// THE global scheduling lock order. Every writer that BLOCKS on a schedule
// check and then COMMITS a scheduled_services row acquires locks in exactly
// this sequence, skipping the rungs it doesn't need — never reordering them:
//
//   1. date-occupancy   'slot-reserve' / `occupancy:<YYYY-MM-DD>`  (THIS module)
//   2. self-booking     'self-booking-confirm' / `<customerId>:<date>`
//   3. technician       'slot-reserve' / `<techId|'unassigned'>:<date>`
//   4. zone             'slot-reserve' / `zone:<zoneId|'unknown'>:<date>`
//   5. global day lock  'self-booking-day-cap' / `<date>`
//                       (availability.acquireSelfBookingDayCapLock)
//   6. customer-comms   `customer-comms:<customerId>`
//                       (utils/customer-comms-lock.js — every writer that
//                       COMMITS a scheduled_services INSERT takes it here,
//                       after the scheduling rungs and BEFORE every row
//                       lock. Unlike rungs 2-5 it is NOT date-scoped and is
//                       shared with NON-scheduling holders — the merge-undo
//                       takes it before FOR-UPDATE-ing customers, journaled
//                       estimates, and visits — so a writer that row-locks
//                       first and then waits on it deadlocks against an
//                       undo holding it and wanting that row. Customer id
//                       unknown until a read? Read UNLOCKED, lock, re-read
//                       — booking.js capture-intent's resolve → lock →
//                       re-resolve idiom.)
//
// Coarsest first. Rung 1 is a whole calendar day and is therefore ALWAYS
// taken first; a consistent global order is what makes the set deadlock-free
// (two writers can share any subset of rungs and still acquire them in the
// same relative order). Multi-date callers take their rung-1 keys in ascending
// date order — use acquireOccupancyLocks(). pg_advisory_xact_lock auto-releases
// at commit/rollback.
//
// The `travel` variant of findConflictingVisits is a plain SELECT with a
// customers LEFT JOIN — it takes no row locks, so it sits under rung 1 exactly
// where the overlap probe already runs and changes nothing in this order.
//
// ROW LOCKS COME AFTER RUNG 1 — the advisory-vs-row-lock half of the order:
// within a writer's txn, rung 1 precedes EVERY row lock the writer takes
// (SELECT ... FOR UPDATE, UPDATE/DELETE row locks, and the KEY SHARE locks
// an INSERT's foreign keys take on referenced rows). A writer that
// row-locks first and then waits on rung 1 deadlocks against a rung-1
// holder that needs that row — concretely: reserveSlot used to FOR UPDATE
// its estimate before rung 1, while createSelfBooking held rung 1 and its
// insert's source_estimate_id FK sat blocked on that estimate row (KEY
// SHARE vs FOR UPDATE). Later rungs MAY follow row locks: every rung key
// is date-scoped and writers take same-date rungs only while holding
// rung 1, so once a writer holds rung 1 no other txn can hold any other
// rung for that date — the writer's remaining rungs can never block, and
// only rung 1 has to beat the row locks. When the row that KEYS rung 1
// must itself be read (commitReservation keys the date lock off its hold
// row's scheduled_date), read it WITHOUT a lock, take rung 1, take the
// row lock, then re-check the keyed field on the locked row — if the date
// moved in between, the held key is wrong; fail into the writer's existing
// recovery (commitReservation throws RESERVATION_EXPIRED into the accept
// flow's re-pick path) instead of taking a second date key mid-txn.
// The estimate-accept txn (routes/estimate-public.js PUT /:token/accept)
// follows the same pattern whenever it will graduate a held slot: its FIRST
// statements read the hold row's scheduled_date UNLOCKED and take rung 1 —
// BEFORE the estimates UPDATE / customers insert row locks that txn takes —
// then pass the locked key down as commitReservation's preLockedDate.
// commitReservation re-checks its own unlocked pre-read against that key
// and fails a moved hold into RESERVATION_EXPIRED without acquiring the new
// date's key; its acquisition of the matching key is a reentrant no-op.
// This closed the former deliberate residual where the accept txn reached
// rung 1 only inside commitReservation, after those row locks — deadlocking
// against a concurrent reserveSlot (rung 1 held, waiting on the estimate
// FOR UPDATE) and killing a customer acceptance as an unmapped 500. The
// accept route additionally maps a residual in-txn deadlock abort
// (PG 40P01) to its retryable 409 conflict shape.
//
// WHY EVERY BLOCKING WRITER MUST TAKE RUNG 1 — not just the tech-blind ones:
// findConflictingVisits is GLOBAL but reads COMMITTED rows only. A writer that
// skips the date lock can hold an UNCOMMITTED overlapping insert while a
// date-lock holder runs its tech-blind check, sees nothing, and commits on top
// of it. So the date lock is not "the lock the tech-blind check needs" — it is
// the lock every writer owes the tech-blind checkers. A narrower rung cannot
// substitute: the rebooker takes rungs 1+3 only, so a zone lock (rung 4) is
// never shared with it and never serializes against it.
//
// THE SECOND HALF OF THE CONTRACT — every rung-1 holder MUST run the global
// predicate (findConflictingVisits, same trx, AFTER the lock, BEFORE its
// insert/commit) and abort on a hit. The lock only SERIALIZES writers; it
// cannot WIDEN what a writer's own check sees. A writer that waits its turn
// on rung 1 and then re-validates a zone-scoped or tech-scoped predicate
// still sails past a committed different-tech / different-zone / unassigned
// row that predicate never selects — serialized double-booking is still
// double-booking. Writers KEEP their narrow checks (they are correct fast
// paths and produce the writer's specific error shapes: zone capacity,
// SLOT_TAKEN variants); the global probe is the backstop behind them, thrown
// as the same conflict error the writer already uses. The one deliberate
// narrowing: the estimate-hold path probes with includeHolds:false — a hold
// must never stack over a COMMITTED visit (the offer->409 dead-end class),
// but hold-vs-hold coexistence stays governed by its narrow tech/zone
// checks, and whichever overlapping hold GRADUATES second is stopped by
// commitReservation's own probe.
//
// WRITERS (each verified against this order; "+ probe" = the global
// predicate runs under rung 1 before that writer's insert/commit):
//   routes/booking.js createSelfBooking ......... 1 -> 2 -> 3(if tech) -> 4 -> 5
//     + probe (no exclusions) after its tech/zone/hold fast-path check.
//   services/availability.js confirmBooking ..... 1 -> 4 -> 5
//     Rung 1 is unconditional here — the ZONE-RESOLVED branch fast-paths a
//     zone-scoped occupied set, so it is exactly the "uncommitted insert the
//     rebooker's global check can't see" case above. + probe on BOTH branches
//     (shared call after the zone fast-path; excludes the onboarding
//     reschedule's replaced service + dispatch rows).
//   services/rebooker.js rescheduleVisit (single)  1 -> 3
//     + probe (IS its primary check — excludes the moving row).
//   services/rebooker.js series sweep ........... 1 (all target dates, sorted,
//     up front, BEFORE the loop's per-sibling rung-3 locks) -> 3 per sibling
//     + probe per occurrence (excludes every sibling moving in the sweep).
//   routes/admin-schedule.js POST / (admin create)  1 -> 6
//     Rung 1 is the txn's FIRST statement, keyed off the requested date,
//     before the comms lock and the customers row lock. + probe on the
//     timed PARENT row right before its insert (cancelled + completed
//     excluded). Recurring children/boosters ride the parent's lock.
//   routes/admin-schedule.js PUT /:id/update-details (date/window move)
//     1 (target date — requested date, else an unlocked peek of the row's
//     own date, re-checked on the locked row) -> 6 -> 3 (tech-day fence)
//     + probe on the locked row, excluding itself, when the date or window
//     changes; terminal rows (record corrections) skip it.
//   services/day-replan/apply.js writeDay (GATE_DAY_REPLAN=true, nightly) .... 1 -> 3 (tech + unassigned) -> row locks
//     One transaction per tech-day: rung 1, the tech-day fence (the technician's day and the unassigned day, as
//     the rebooker's single path takes them), then FOR UPDATE on every live row of the date in id order. The day
//     is read again under the locks and must equal the validated plan (version hash of the date, every stop's
//     signature, the blocks). Every moved visit is written in the same transaction, and the FINAL state is then
//     probed with findConflictingVisits (excluding the visit itself, so the other moved visits count at their
//     new hours); a hit rolls everything back. Reminders sync only after the commit.
//   services/slot-reservation.js reserveSlot .... 1 -> 3 -> 4
//     Rung 1 is the txn's FIRST statement — keyed off the slotId, before
//     the estimate FOR UPDATE (the row-lock rule above; the FK deadlock).
//     + probe with includeHolds:false (committed visits only — see above;
//     its own estimate's stale holds were already deleted in-txn). The
//     same-slot REFRESH leg (idempotent retry) runs the same probe under
//     the same rung-1 lock BEFORE extending the hold's expiry — a hold
//     whose window a committed visit has since taken is superseded
//     (released, delete-only) and the reserve throws instead of refreshing.
//     Capacity holds also take selected-technician and unassigned day fences
//     in canonical order before any row lock. This fences dispatch membership
//     changes from another technician to unassigned through certification.
//   services/slot-reservation.js commitReservation  1 -> 3 (capacity)
//     Keys rung 1 off an UNLOCKED read of the hold row's date; its
//     FOR UPDATE follows the lock, and a date moved in between fails into
//     RESERVATION_EXPIRED (the row-lock rule above). Inside the estimate-
//     accept txn the SAME key was already pre-locked at txn start and
//     passed as preLockedDate — a pre-read/preLockedDate mismatch fails
//     into RESERVATION_EXPIRED before any lock, and the matching-key
//     acquisition is a reentrant no-op. Capacity commits pre-acquire both
//     selected-technician and unassigned day fences before row locks; callers
//     pass the technician alongside preLockedDate, and both identities are
//     rechecked before further acquisition or route-order writes.
//     + probe with includeHolds:false excluding its own hold row — runs even
//     when no accept-time duration resolved (the narrow tech-scoped check is
//     skipped then, but graduation still commits real occupancy).
//
// ESTIMATE-HOLD PATH — why rungs 3+4 do NOT cover it, and rung 1 was added:
// reserveSlot inserts a customer-NULL hold row that findConflictingVisits
// COUNTS (includeHolds), and commitReservation graduates that hold to a real
// booking while possibly WIDENING window_end (the commit-time duration can
// exceed the held one). Both are therefore real occupancy writers. Their zone
// leg (rung 4) serializes them against the self-booking writers only —
// the rebooker takes rungs 1+3 and NO zone lock, so an estimate hold and a
// rebooker move on the same date shared nothing and could interleave. The
// unassigned case is worse: commitReservation's own conflict query drops its
// technician predicate when the row has no tech, making it a tech-blind
// writer outright. Both now take rung 1 first. commitReservation is often
// handed the estimate-accept transaction (routes/estimate-public.js) — that
// txn pre-acquires rung 1 as its FIRST statement (before its estimate and
// customer row locks) and hands the key down as preLockedDate, so rung 1
// still precedes every row lock in that txn and commitReservation's own
// acquisition is a reentrant no-op.
//
// EXEMPT — read-only or occupancy-shrinking, no lock required:
//   routes/booking.js buildBookingAvailability, availability.getAvailableSlots,
//   auto-dispatch/candidate-slots, estimate-slot-availability.js + find-time
//     — OFFER surfaces. They read (listOccupiedWindows) and commit nothing;
//       every offer is re-validated under lock at its own commit gate.
//   services/rain-out.js — computes the batch and delegates EVERY write to
//     rebooker.rescheduleVisit, so its moves take rungs 1+3 there.
//   services/call-recording-processor.js booking txn — the ONE writer whose
//     COMMIT is exempt by owner rule (book + flag, never block). Since the
//     2026-09-11 capacity activation ruling it TRIES rungs 1 + 3 through
//     fenceBookingDay (bounded non-blocking polling, ~1.5s cap) before its
//     conflict read and each INSERT; a granted fence makes the phone row
//     visible to a concurrent capacity certification (arrival-route.js
//     verifyArrivalCapacity's FOR UPDATE cannot see a phantom INSERT under
//     READ COMMITTED, and its route certification holds rung 1 through
//     commit — so a phone writer holding rung 1 has either committed before
//     that read or waits until after that commit). A missed fence falls back
//     to today's unfenced insert: the booking never fails or stalls on a
//     lock. try-locks never wait, so the phone txn can never be a deadlock
//     participant even though it row-locks leads/customers/estimates after
//     the fence. Reliable DETECTION stays post-commit: a
//     dedicated short rung-1 transaction (date locks — one per distinct
//     date, sorted ascending — + one findConflictingVisits read PER ROW the
//     call created, the primary and its follow-up child each against its
//     own date/window; no row locks) re-checks and feeds the triage card.
//     Serializing just the CHECK suffices because every
//     committing writer runs the global predicate under rung 1: by the time
//     the recheck's lock is granted, a concurrent writer either already saw
//     the call booking's committed row (and aborted itself) or committed
//     first and is visible to the recheck.
//   slot-reservation releaseReservation / releaseExpiredReservations — delete
//     only. Removing occupancy can never create an overlap.
// ===========================================================================
const OCCUPANCY_LOCK_NS = 'slot-reserve';

function occupancyLockKey(dateStr) {
  return `occupancy:${String(dateStr).split('T')[0]}`;
}

async function acquireOccupancyLock(trx, dateStr) {
  await trx.raw(
    'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
    [OCCUPANCY_LOCK_NS, occupancyLockKey(dateStr)],
  );
}

// Non-blocking variant for callers that reach rung 1 LATE — e.g. payment
// activation already holds invoice/term row locks when it decides to seed a
// timed visit. Waiting there could deadlock against a booking that holds the
// date lock and wants those rows; trying-and-failing lets the caller degrade
// (seed windowless, file an exception) instead. Returns true iff the lock was
// acquired; like the blocking form it is transaction-scoped.
async function tryAcquireOccupancyLock(trx, dateStr) {
  const result = await trx.raw(
    'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked',
    [OCCUPANCY_LOCK_NS, occupancyLockKey(dateStr)],
  );
  const row = result?.rows ? result.rows[0] : (Array.isArray(result) ? result[0] : result);
  return row?.locked === true;
}

// Bounded, NON-BLOCKING fence for the phone-booking writer (owner ruling
// 2026-09-11, option 1): try rung 1 (`occupancy:<date>`) then rung 3
// (`<techId|unassigned>:<date>`, tech-day-lock.js) with pg_try_advisory_xact_lock,
// re-trying every `pollMs` until `waitMs` elapses. A capacity certification
// holds these for milliseconds, so the caller effectively never waits; when
// the cap expires the caller books exactly as before (unfenced + post-commit
// conflict flag). Never throws for a lock miss — only for a query failure the
// caller already treats as best-effort. Any key granted stays held through
// the transaction (xact advisory locks cannot be released early); `acquired`
// is true only when EVERY key was granted, so a partial grant reports as a
// missed fence. Sleeps happen in Node, not in Postgres (no pg_sleep on the
// connection), and the last sleep is clamped to the remaining budget so the
// cap is a HARD cap on wall time (codex #4368 r1 P2): the final try lands at
// the deadline, never past it. A query error (statement timeout, connection
// reset) propagates — callers run this inside a savepoint so PostgreSQL's
// aborted-transaction state never reaches the booking itself.
const CALL_BOOKING_FENCE_WAIT_MS = 1500;
const CALL_BOOKING_FENCE_POLL_MS = 50;

function bookingFenceWaitMs() {
  const raw = Number(process.env.CALL_BOOKING_FENCE_WAIT_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : CALL_BOOKING_FENCE_WAIT_MS;
}

// Every result carries the deadline it ran against so a caller can pass it
// back for a re-fence (see fenceDeadline).
async function fenceBookingDay(trx, options = {}) {
  const { date, techId = null, pollMs = CALL_BOOKING_FENCE_POLL_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = () => Date.now() } = options;
  const deadline = fenceDeadline(options, now);
  const dateStr = String(date || '').split('T')[0];
  const keys = [];
  const miss = (reason) => ({ acquired: false, keys, reason, deadline });
  if (!dateStr) return miss('no_date');
  const { lockTechDays } = require('./tech-day-lock');
  let haveOccupancy = false;
  for (;;) {
    // Canonical order: rung 1 before rung 3, exactly like every blocking
    // writer. A granted rung is kept (xact-scoped) and not re-requested.
    // The clock is re-read after EVERY awaited attempt (codex #4368 r4 P2):
    // a slow round trip can return past the deadline, and neither the next
    // rung nor a late grant may then count — the cap bounds the decision,
    // not just the sleeps. (A granted rung stays held; it still serializes,
    // it is just not reported as a fence the booking waited for.) Strictly
    // past: an attempt landing exactly on the deadline still counts, so an
    // exhausted budget (the unassigned re-fence) gets one try per rung.
    if (!haveOccupancy) {
      haveOccupancy = await tryAcquireOccupancyLock(trx, dateStr);
      if (haveOccupancy) keys.push(occupancyLockKey(dateStr));
      if (now() > deadline) return miss(haveOccupancy ? 'deadline_exceeded' : 'date_busy');
    }
    if (haveOccupancy) {
      const techKeys = await lockTechDays(trx, [{ techId, date: dateStr }], { wait: false });
      if (techKeys) {
        keys.push(...techKeys);
        return now() > deadline ? miss('deadline_exceeded') : { acquired: true, keys, deadline };
      }
    }
    if (!await pausedWithinBudget({ deadline, now, sleep, pollMs })) return miss(haveOccupancy ? 'tech_day_busy' : 'date_busy');
  }
}

// An absolute `deadline` (same clock as `now`) wins over `waitMs`, so a
// re-fence runs inside the budget its first attempt was given rather than
// starting a fresh one (codex r2 P2).
function fenceDeadline({ deadline = null, waitMs = bookingFenceWaitMs() }, now) {
  return Number.isFinite(deadline) ? deadline : now() + Math.max(0, waitMs);
}

// One poll pause, clamped to the remaining budget (codex r1 P2) and re-checked
// after waking (codex r3 P2): a delayed event loop can oversleep the clamped
// timer, and a rung released after the cap must not be tried. Returns false
// when the budget is spent, before or after the pause.
async function pausedWithinBudget({ deadline, now, sleep, pollMs }) {
  const remaining = deadline - now();
  if (remaining <= 0) return false;
  await sleep(Math.max(1, Math.min(pollMs, remaining)));
  return now() < deadline;
}

// Acquire the date-wide occupancy lock for MANY dates in one transaction
// (series reschedules probe/write several target dates). Dedups + sorts so two
// concurrent multi-date movers always grab a shared pair in the SAME order and
// can never deadlock by swapping them.
async function acquireOccupancyLocks(trx, dateStrs) {
  const dates = [...new Set(
    (dateStrs || []).filter(Boolean).map((d) => String(d).split('T')[0]),
  )].sort();
  for (const d of dates) {
    // Sequential on purpose: a Promise.all would fire the lock statements in
    // arbitrary completion order, defeating the sorted-acquisition guarantee.
    await acquireOccupancyLock(trx, d);
  }
}

// Matches createSelfBooking's commit-gate status predicate. See header.
const DEFAULT_EXCLUDE_STATUSES = NOT_A_ROUTE_STOP_STATUSES;

const SIZING_STOP_COLUMNS = [
  'property_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
];

const CONFLICT_COLUMNS = [
  'id', 'customer_id', 'technician_id', 'scheduled_date',
  'window_start', 'window_end', 'status', 'service_type', 'service_key_snapshot',
  'estimated_duration_minutes', 'reservation_expires_at', 'source_estimate_id',
  'reservation_service_mix',
  // Seeded-placeholder identity (recurring child, still pending, never
  // customer-confirmed) — the rebooker's beyond-horizon series check reads
  // these to tell a disposable seeded row from a real booking.
  'is_recurring', 'recurring_parent_id', 'customer_confirmed',
  // Planning-minute input (planning-minutes.js), with service_type and
  // is_recurring above: stopCreditResolver credits a re-service at 15.
  'is_callback', 'followup_included', 'notes',
];

// One log line each time a staff save's route check comes back with a warning
// (arrivalWindow roads 'cache', or `detail`), so a live case can be told apart from the
// numbers it left: why, what the placement did, which stops were late and where the drive times came
// from. Ids only, no names. Never throws.
// A staff save's route check: it reads cached road times (roads 'cache'), or a caller asked for `detail`.
function isStaffSaveCheck(arrivalWindow) {
  return arrivalWindow?.roads === 'cache' || arrivalWindow?.detail === true;
}

// The unchanged sentence beside a worded warning, for snapshots.
function baseWarningField(fit) {
  return fit.baseWarning ? { base_warning: fit.baseWarning } : {};
}

function logRouteWarning(fit, arrivalWindow, date) {
  try {
    if (!fit || fit.feasible || !isStaffSaveCheck(arrivalWindow)) return;
    const d = fit.diagnostics || {};
    logger.info(`[route-warning] service=${arrivalWindow.serviceId || '-'} date=${String(date).split('T')[0]}`
      + ` reason=${fit.reason} placement=${d.placement || '-'} late=${(d.lateStopIds || []).join(',') || '-'}`
      + ` travel=${d.travelSource || '-'}${d.cause ? ` cause=${d.cause}` : ''}`);
  } catch { /* a log line never fails a save */ }
}

/**
 * Overlapping scheduled_services rows for one date + window. Tech-blind.
 *
 * @param {object} args
 * @param {object} [args.db]                knex instance OR transaction
 * @param {string} args.date               ET calendar date 'YYYY-MM-DD'
 *                                          (scheduled_date is a plain DATE)
 * @param {string} args.windowStart        'HH:MM' / 'HH:MM:SS'
 * @param {string} args.windowEnd          'HH:MM' / 'HH:MM:SS'
 * @param {Array}  [args.excludeServiceIds] rows to ignore — the row being
 *                                          moved, plus (for batch moves like
 *                                          rain-out route pushes / series
 *                                          shifts) every sibling moving in
 *                                          the same sweep.
 * @param {string} [args.excludeCustomerId] ignore this customer's own rows
 *                                          (callers with their own
 *                                          same-customer semantics).
 * @param {Array}  [args.excludeStatuses]   statuses that do NOT occupy —
 *                                          default ['cancelled'].
 * @param {boolean}[args.includeHolds]      false drops live estimate holds
 *                                          (customer_id NULL + live
 *                                          reservation_expires_at) from the
 *                                          result; default true — holds
 *                                          occupy real route time.
 * @param {{lat:number|null,lng:number|null}} [args.travel]
 *                                          The NEW stop's pin. When given AND
 *                                          GATE_SLOT_TRAVEL_GAP is on, a row
 *                                          also conflicts when the free time
 *                                          between it and the window is below
 *                                          modeled drive + buffer
 *                                          (scheduling/travel-gap.js); rows
 *                                          carry `conflict_reason`
 *                                          ('overlap' | 'travel_gap'). Nulls
 *                                          are fine (buffer-only). Omitted or
 *                                          gate off → the overlap SQL below,
 *                                          byte for byte.
 * @param {string|number|null} [args.technicianId]
 *                                          Opt-in technician scope (see the
 *                                          header): with GATE_MULTI_TECH_CONFIRM
 *                                          on, only rows with
 *                                          this technician_id or a NULL one
 *                                          count. Omitted/null → tech-blind.
 * @returns {Promise<Array>} overlapping rows (chronological), [] if none.
 */
async function findConflictingVisits({
  db = defaultDb,
  date,
  windowStart,
  windowEnd,
  excludeServiceIds = [],
  excludeCustomerId = null,
  excludeStatuses = DEFAULT_EXCLUDE_STATUSES,
  includeHolds = true,
  includeInterviews = false,
  travel,
  arrivalWindow,
  technicianId = null,
} = {}) {
  if (!date || !windowStart || !windowEnd) return [];
  const excludeIds = (excludeServiceIds || []).filter(Boolean).map(String);
  const scopeTechId = technicianId != null && technicianId !== '' && techScopedConfirmActive()
    ? String(technicianId) : null;
  // Every branch's tail: live make-room destinations (mode on) count like the hold rows they belong to.
  const destinations = { db, date, windowStart, windowEnd, excludeIds, excludeStatuses, scopeTechId, includeHolds };

  // Only staff callers explicitly opt into this advisory placement check.
  // Public booking/reservation and customer reschedule contracts stay on
  // their existing overlap/travel probes. The save caller already holds
  // the date-wide occupancy lock; this is a read of that same transaction.
  if (arrivalWindow) {
    const { arrivalWindowRoutingEnabled, checkArrivalPlacement } = require('./arrival-route');
    if (arrivalWindowRoutingEnabled()) {
      const fit = await checkArrivalPlacement({
        conn: db, ...arrivalWindow, date: String(date).split('T')[0],
        // Staff saves read cached road times (roads: 'cache'): their failure carries the diagnostics
        // the log line below records, and its words.
        detail: isStaffSaveCheck(arrivalWindow),
        // A caller may give the arrival check its own exclusion list (the
        // series carry keeps a carried stop's members visible so the stop is
        // judged as ONE grouped stop); otherwise the occupancy list applies.
        windowStart, windowEnd, excludeServiceIds: arrivalWindow.excludeServiceIds || excludeIds,
      });
      logRouteWarning(fit, arrivalWindow, date);
      // Interviews merge into this branch too (Codex r4 P2): an admin move
      // whose window overlaps a booked interview gets the conflict row.
      return withMakeRoomDestinations(await withInterviewConflicts(fit.feasible ? [] : [{
        ...fit.target, id: arrivalWindow.serviceId,
        window_start: windowStart, window_end: windowEnd,
        conflict_reason: fit.reason, warning: fit.warning,
        // The sentence a staff save shows is worded with the stop and
        // minutes; `base_warning` keeps the unchanged one for any snapshot that compares warnings.
        ...baseWarningField(fit),
      }], { db, date, windowStart, windowEnd, includeInterviews }), destinations);
    }
  }

  if (travel !== undefined && travelGapEnabled()) {
    return withMakeRoomDestinations(await withInterviewConflicts(await findConflictingVisitsWithTravel({
      db, date, windowStart, windowEnd, excludeIds, excludeCustomerId, excludeStatuses, includeHolds, travel, scopeTechId, technicianId,
    }), { db, date, windowStart, windowEnd, includeInterviews }), destinations);
  }

  const query = db('scheduled_services')
    .where('scheduled_date', String(date).split('T')[0])
    .whereNotIn('status', excludeStatuses)
    .where(bookedVisitOrLiveHold)
    // COALESCE the nullable window_end (admin edits can leave a start with
    // no end) — same predicate as slot-reservation/rebooker/createSelfBooking.
    // window_start-NULL placeholder rows evaluate NULL here and stay inert.
    .whereRaw(
      "((window_start < ?::time AND COALESCE(window_end, window_start + ((COALESCE(NULLIF(estimated_duration_minutes, 0), ?)::text || ' minutes')::interval)) > ?::time) OR reservation_service_mix->>'version' = '2')",
      [windowEnd, DEFAULT_DURATION_MINUTES, windowStart],
    );
  // GATE_VISIT_HOLD: a held visit blocks no time slot (gate off: no clause).
  excludeHeld(query, 'scheduled_services');
  if (excludeIds.length) query.whereNotIn('id', excludeIds);
  if (scopeTechId) applyTechScope(query, 'technician_id', scopeTechId);
  if (excludeCustomerId) {
    // customer_id <> ? is NULL (not true) for customer-NULL hold rows, so a
    // bare whereNot would silently drop every hold — keep them explicitly.
    query.where((q) => {
      q.whereNull('customer_id').orWhereNot('customer_id', excludeCustomerId);
    });
  }
  if (!includeHolds) {
    // Hold rows are customer_id NULL with a reservation stamp; everything
    // else (including committed customer-NULL legacy rows without one) stays.
    query.where((q) => {
      q.whereNotNull('customer_id').orWhereNull('reservation_expires_at');
    });
  }
  const rows = await query.select(CONFLICT_COLUMNS).orderBy('window_start', 'asc');
  if (!Array.isArray(rows)) return [];
  // SQL already filters ordinary visits. Combined members need the full
  // allocation span, while callers still receive the original database rows.
  const occupied = occupiedRows(rows);
  const visits = rows.filter((row, index) => row.reservation_service_mix?.version !== 2
    || (occupied[index].startMin != null && windowsOverlap(timeToMinutes(windowStart), timeToMinutes(windowEnd),
      occupied[index].startMin, occupied[index].endMin)));
  return withMakeRoomDestinations(await withInterviewConflicts(visits, { db, date, windowStart, windowEnd, includeInterviews }), destinations);
}

// ---- recruiting interviews as occupancy ------------------------------------
// The owner's booked interviews (job_applications.interview_at, PR #4623)
// occupy the calendar like a visit. Customer booking writers opt in with
// `includeInterviews: true` (availability confirm, routes/booking.js,
// slot-reservation.js) and receive them as synthetic conflict rows
// (`conflict_reason: 'interview'`, id `interview:<appId>`, no customer,
// window = interview ±15 min). OPT-IN, not default: the read is one extra
// raw statement on the caller's connection, and the staff/automation
// callers of this reader (rebooker, rain-out, renewals, admin schedule, ...)
// stay byte-identical until interviews are represented as calendar rows
// themselves (owner decision pending — see the PR). FAIL-CLOSED (Codex r28
// P1): every `includeInterviews: true` caller is a commit-time mirror
// guard (booking, confirmation, reservation refresh/commit, rebooker), so
// a failed read must propagate as a retryable error — a swallowed failure
// would let a customer visit commit over an existing interview. Only a
// connection that cannot run raw SQL at all (unit-test doubles) reads as
// "no interviews". Display/offer readers do not come through here: the
// slot builder reads interview windows via interview-slots.js.
// Interview conflicts ALONE, for a caller whose visit check runs elsewhere
// (capacity mode: verifyArrivalCapacity reads only scheduled_services, so a
// booked interview must still be probed — Codex #4623 r15 P1).
async function findInterviewConflicts({ db, date, windowStart, windowEnd }) {
  return withInterviewConflicts([], { db, date, windowStart, windowEnd, includeInterviews: true });
}

async function withInterviewConflicts(visits, { db, date, windowStart, windowEnd, includeInterviews }) {
  if (includeInterviews !== true) return visits;
  const dateStr = String(date).split('T')[0];
  let interviews = [];
  try {
    interviews = await bookedInterviewConflictRows(db, dateStr, timeToMinutes(windowStart), timeToMinutes(windowEnd));
  } catch (err) {
    // 42P01 = the recruiting tables are not provisioned in this database at
    // all (a schema-subset test database) — there can be no applicants and
    // so no interviews: a definite answer, not an outage (same rule as
    // recruiting-inbound.js).
    if (err && err.code === '42P01') return visits;
    // Propagate, never degrade to "no interviews": the caller is a commit
    // guard and its transaction must fail (the read ran in a savepoint, so
    // the transaction itself is still usable for the caller's rollback).
    logger.warn(`[occupancy] interview occupancy read FAILED for ${dateStr}: ${err && err.name ? err.name : 'Error'}${err && err.code ? ` ${err.code}` : ''}`);
    const wrapped = new Error('interview occupancy could not be read');
    wrapped.name = 'InterviewOccupancyReadError';
    wrapped.code = 'INTERVIEW_OCCUPANCY_UNAVAILABLE';
    wrapped.retryable = true;
    wrapped.cause = err;
    throw wrapped;
  }
  return interviews.length ? [...visits, ...interviews] : visits;
}

// One constant-SQL raw read (parameterized), deliberately NOT a query-builder
// chain on the caller's connection: this is an ancillary read and must never
// take a place in the caller's builder sequence. Returns synthetic conflict
// rows for interviews overlapping [startMin, endMin) on the ET date.
async function bookedInterviewConflictRows(db, dateStr, startMin, endMin) {
  if (!db || typeof db.raw !== 'function') return [];
  const dayStart = parseETDateTime(`${dateStr}T00:00`);
  // Next ET calendar date at ITS midnight (addETDays alone lands at noon UTC).
  const np = etParts(addETDays(dayStart, 1));
  const dayEnd = parseETDateTime(`${np.year}-${String(np.month).padStart(2, '0')}-${String(np.day).padStart(2, '0')}T00:00`);
  const statusList = INTERVIEW_BLOCKING_STATUSES.map(() => '?').join(', ');
  const sql = `SELECT id, interview_at, interview_end_at FROM job_applications
      WHERE status IN (${statusList}) AND interview_at IS NOT NULL AND interview_at >= ? AND interview_at < ?`;
  // Bounds widened by the buffer on both sides (Codex r11 P2): an interview
  // just past midnight blocks the previous day's last minutes through its
  // buffer, and one ending near midnight reaches into the next day. The
  // computed windows are clipped to the day below.
  const readFrom = new Date(dayStart.getTime() - (INTERVIEW_SLOT_MINUTES + INTERVIEW_BUFFER_MINUTES) * 60 * 1000);
  const readTo = new Date(dayEnd.getTime() + INTERVIEW_BUFFER_MINUTES * 60 * 1000);
  const bindings = [...INTERVIEW_BLOCKING_STATUSES, readFrom, readTo];
  // Inside a caller's transaction this optional read runs in a SAVEPOINT
  // (knex nests a transaction as one): a failure rolls back only the
  // savepoint, so the caller's transaction stays usable for its own
  // insert/update instead of dying with 25P02 (Codex r7 P1).
  // `isTransaction` is knex's own marker on a transactor (knex 3.x,
  // lib/execution/transaction.js: `transactor.isTransaction = true`) —
  // pinned by scheduling-occupancy.test.js against a knex upgrade.
  const res = (db.isTransaction && typeof db.transaction === 'function')
    ? await db.transaction((sp) => sp.raw(sql, bindings))
    : await db.raw(sql, bindings);
  const rows = Array.isArray(res) ? res : (res && Array.isArray(res.rows) ? res.rows : []);
  const out = [];
  for (const r of rows) {
    // Only well-formed interview rows count (a test double or a foreign raw
    // result must never manufacture a conflict).
    if (!r || !r.id || !Number.isFinite(new Date(r.interview_at).getTime())) continue;
    const s = new Date(r.interview_at).getTime() - INTERVIEW_BUFFER_MINUTES * 60 * 1000;
    const e = (r.interview_end_at ? new Date(r.interview_end_at).getTime() : new Date(r.interview_at).getTime() + INTERVIEW_SLOT_MINUTES * 60 * 1000)
      + INTERVIEW_BUFFER_MINUTES * 60 * 1000;
    // Clip to this day; a buffered interval that never touches the day is skipped.
    if (e <= dayStart.getTime() || s >= dayEnd.getTime()) continue;
    const sp = etParts(new Date(Math.max(s, dayStart.getTime())));
    const ep = etParts(new Date(Math.min(e, dayEnd.getTime() - 60 * 1000)));
    const wStart = `${String(sp.hour).padStart(2, '0')}:${String(sp.minute).padStart(2, '0')}`;
    const wEnd = `${String(ep.hour).padStart(2, '0')}:${String(ep.minute).padStart(2, '0')}`;
    if (!windowsOverlap(startMin, endMin, timeToMinutes(wStart), timeToMinutes(wEnd))) continue;
    out.push({
      id: `interview:${r.id}`,
      customer_id: null,
      status: 'interview',
      service_type: 'Interview',
      scheduled_date: dateStr,
      window_start: wStart,
      window_end: wEnd,
      estimated_duration_minutes: Math.max(0, timeToMinutes(wEnd) - timeToMinutes(wStart)),
      reservation_expires_at: null,
      conflict_reason: 'interview',
    });
  }
  return out;
}

// ---- live make-room destinations as occupancy (GATE_BOOKING_MAKE_ROOM on) ---
// A live make-room hold (scheduling/booking-make-room.js, slot-reservation.js) keeps its own window, which every
// reader here already counts as a hold, AND the new hour of each regular stop its chain moves when the estimate
// customer accepts (`make_room_moves.moves[]`: `to`, `widthMin` long). Every reader that counts holds counts those
// destinations too: the offer side (listOccupiedWindows) and the commit side (findConflictingVisits, includeHolds,
// the default). So no other booking surface (/book, availability confirm, the voice agent, the rebooker, the call
// and follow-up writers; staff saves as their advisory warning) offers or takes an hour a live chain still needs
// (Codex #7796 P2). A destination comes back as the hold's row at that hour: the hold's own id, technician, status
// and expiry, the destination as its window, `conflict_reason: 'make_room_destination'` (never waivable, never a
// seeded placeholder). Left out: a hold the caller excludes by id, and a hold whose chain moves a visit the caller
// excludes (the caller is moving that stop, so the chain no longer stands; its accept re-proves and refuses). The
// status filter and technician scope are the hold row's own. Mode not on (off, shadow), or a connection with no raw
// SQL (unit-test doubles): no read, every result byte-identical. One parameterized raw read, in a savepoint inside a
// caller's transaction (the interview read's reasons). A failed read propagates: the commit-side callers are guards.
const MAKE_ROOM_DESTINATION_SQL = `SELECT id, technician_id, status, service_type, reservation_expires_at, source_estimate_id,
    to_char(scheduled_date, 'YYYY-MM-DD') AS date_key, make_room_moves
  FROM scheduled_services
  WHERE scheduled_date BETWEEN ?::date AND ?::date
    AND customer_id IS NULL AND reservation_expires_at > NOW() AND make_room_moves IS NOT NULL
    AND status::text <> ALL(?::text[])
    AND id::text <> ALL(?::text[])
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(make_room_moves->'moves') AS own WHERE own->>'id' = ANY(?::text[]))
    AND (?::text IS NULL OR technician_id IS NULL OR technician_id::text = ?::text)
  ORDER BY scheduled_date, id`;

function makeRoomDestinationsOn() {
  try { return require('./booking-make-room').bookingMakeRoomMode() === 'on'; } catch { return false; }
}

// Every destination of every live make-room hold in [dateFrom, dateTo]: [{ row, date, startMin, endMin }], one per move.
async function liveMakeRoomDestinations(db, { dateFrom, dateTo, excludeIds = [], excludeStatuses = [], scopeTechId = null }) {
  if (!db || typeof db.raw !== 'function' || !makeRoomDestinationsOn()) return [];
  const bindings = [dateFrom, dateTo, (excludeStatuses || []).map(String), excludeIds, excludeIds, scopeTechId, scopeTechId];
  const res = (db.isTransaction && typeof db.transaction === 'function')
    ? await db.transaction((sp) => sp.raw(MAKE_ROOM_DESTINATION_SQL, bindings))
    : await db.raw(MAKE_ROOM_DESTINATION_SQL, bindings);
  const clock = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;
  const holds = Array.isArray(res?.rows) ? res.rows : [];
  return holds.flatMap((hold) => (Array.isArray(hold.make_room_moves?.moves) ? hold.make_room_moves.moves : []).map((move) => {
    const startMin = timeToMinutes(move.to);
    const endMin = startMin + Number(move.widthMin);
    if (startMin == null || !(endMin > startMin)) return null;
    return {
      date: hold.date_key,
      startMin,
      endMin,
      row: {
        id: hold.id, customer_id: null, technician_id: hold.technician_id, scheduled_date: hold.date_key,
        window_start: clock(startMin), window_end: clock(endMin), status: hold.status, service_type: hold.service_type,
        service_key_snapshot: null, estimated_duration_minutes: endMin - startMin,
        reservation_expires_at: hold.reservation_expires_at, source_estimate_id: hold.source_estimate_id,
        reservation_service_mix: null, is_recurring: false, recurring_parent_id: null, customer_confirmed: false,
        is_callback: false, conflict_reason: 'make_room_destination',
      },
    };
  }).filter(Boolean));
}

// findConflictingVisits' tail: the live destinations that overlap the window, one row per hold.
async function withMakeRoomDestinations(visits, { db, date, windowStart, windowEnd, excludeIds, excludeStatuses, scopeTechId, includeHolds }) {
  if (includeHolds === false) return visits;
  const dateStr = String(date).split('T')[0];
  const startMin = timeToMinutes(windowStart);
  const endMin = timeToMinutes(windowEnd);
  const rows = [];
  for (const dest of await liveMakeRoomDestinations(db, { dateFrom: dateStr, dateTo: dateStr, excludeIds, excludeStatuses, scopeTechId })) {
    if (windowsOverlap(startMin, endMin, dest.startMin, dest.endMin) && !rows.some((row) => row.id === dest.row.id)) rows.push(dest.row);
  }
  return rows.length ? [...visits, ...rows] : visits;
}

// Expected-minutes credit for EXISTING stops (owner ruling 2026-09-23): one
// resolver per row set, shared by the commit-side travel probe and
// listOccupiedWindows (the offer-side mirrors in routes/booking.js and
// availability.js) so both sides credit an existing stop identically. A
// version-2 combined allocation is expanded by occupiedRows to the SUM of
// its members' work spans — its credit is summed the same way, or the
// expanded stop reads as finished after its first member and the remaining
// allocated work is credited toward travel (Codex r1 P1). Keyed exactly as
// occupiedRows keys the span. Reads the catalog cache synchronously — the
// caller preloads with ensureCatalogLoaded (no cache → window length, zero
// padding). While the owner planning table is live, a stop the table names
// credits the table's minutes, as the night router plans it (owner
// 2026-11-09, expected-service-minutes.js stopExpectedMinutesSync).
function stopCreditResolver(rows) {
  const expectedByAllocation = new Map();
  for (const row of rows) {
    const key = allocationKey(row);
    if (!key) continue;
    const s = timeToMinutes(row.window_start);
    const e = timeToMinutes(row.window_end);
    const span = s != null && e != null && e > s ? e - s
      : (Number(row.estimated_duration_minutes) > 0 ? Number(row.estimated_duration_minutes) : DEFAULT_DURATION_MINUTES);
    const own = stopExpectedMinutesSync(row, span);
    expectedByAllocation.set(key, (expectedByAllocation.get(key) || 0) + own);
  }
  return (row, windowMinutes) => {
    const allocation = allocationKey(row);
    if (allocation) return Math.min(expectedByAllocation.get(allocation) || windowMinutes, windowMinutes);
    return stopExpectedMinutesSync(row, windowMinutes);
  };
}

function coordNum(value) {
  if (value == null || typeof value === 'boolean' || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function graceTargetSpec(travel, candidate, candidateWindowMinutes) {
  if (travel?.serviceId) return { serviceId: travel.serviceId };
  return {
    prospective: {
      lat: coordNum(candidate?.lat),
      lng: coordNum(candidate?.lng),
      service_type: travel?.serviceType || null,
      estimated_duration_minutes: candidateWindowMinutes,
      is_callback: Boolean(travel?.isCallback),
      ...(travel?.prospectiveService || {}),
    },
  };
}

// Whole-route feasibility predicate (`placementAllowsGrace`) is imported from
// `./travel-gap` so offer-side certification (customer-route-check.js) and
// commit-side grace waiver share one source of truth.

/**
 * Whole-route verification before waiving a strict non-overlapping travel_gap
 * conflict in hour/`plan` mode (Codex P1 guard): pairwise grace alone could
 * otherwise chain late arrivals beyond a downstream stop's 2-hour arrival window.
 * Fails closed on any missing route context, unverified route, fixed blocker,
 * or non-feasible placement.
 */
async function routeAllowsGracedCandidate({
  db, date, windowStart, windowEnd, candidateWindowMinutes, technicianId, excludeIds, travel, candidate,
}) {
  const techId = technicianId ?? travel?.technicianId ?? null;
  const lat = coordNum(candidate?.lat);
  const lng = coordNum(candidate?.lng);
  if (!techId || lat == null || lng == null) return false;
  try {
    const arrivalRoute = require('./arrival-route');
    if (!arrivalRoute.arrivalWindowRoutingEnabled()) return false;
    const context = await arrivalRoute.loadArrivalRouteContext({
      conn: db,
      date: String(date).split('T')[0],
      technicianId: techId,
      excludeServiceIds: excludeIds || [],
      ...graceTargetSpec(travel, candidate, candidateWindowMinutes),
    });
    if (!context) return false;
    const reinsertUnnumbered = context?.target?.route_order == null;
    const result = arrivalRoute.evaluateArrivalPlacement(context, {
      windowStart: String(windowStart).slice(0, 5),
      windowEnd: String(windowEnd).slice(0, 5),
      durationMinutes: candidateWindowMinutes,
      ...(reinsertUnnumbered ? { place: true } : {}),
      explain: true,
    });
    return placementAllowsGrace(result);
  } catch {
    return false;
  }
}

async function resolveTravelConflicts({
  db, date, windowStart, windowEnd, candidateWindowMinutes, technicianId, excludeIds, travel, candidate, stops,
}) {
  const strictConflicts = travelGapConflicts(candidate, stops, { arrivalGraceMinutes: 0 });
  const techId = technicianId ?? travel?.technicianId ?? null;
  if (!strictConflicts.length || travel?.allowArrivalGrace !== true || !techId) return strictConflicts;
  const grace = travelGapArrivalGraceMinutes();
  if (!(grace > 0)) return strictConflicts;
  if (travelGapConflicts(candidate, stops, {
    arrivalGraceMinutes: grace,
    technicianId: techId,
    requireAssignedTech: true,
  }).length > 0) {
    return strictConflicts;
  }
  const routeOk = await routeAllowsGracedCandidate({
    db, date, windowStart, windowEnd, candidateWindowMinutes, technicianId: techId, excludeIds, travel, candidate,
  });
  return routeOk ? [] : strictConflicts;
}

/**
 * Travel-gap variant (GATE_SLOT_TRAVEL_GAP): every occupying row on the date,
 * with divergence-guarded coordinates, filtered in JS to the rows that either
 * overlap the window (same half-open predicate as the SQL path) or are the
 * candidate's immediate route neighbours sitting closer than modeled drive +
 * buffer (scheduling/travel-gap.js travelGapConflicts). Same status / hold /
 * exclusion conventions as the SQL path; windowless placeholder rows stay
 * inert (whereNotNull).
 */
async function findConflictingVisitsWithTravel({
  db, date, windowStart, windowEnd, excludeIds, excludeCustomerId, excludeStatuses, includeHolds, travel, scopeTechId = null, technicianId,
}) {
  const candStart = timeToMinutes(windowStart);
  const candEnd = timeToMinutes(windowEnd);
  if (candStart == null || candEnd == null) return [];
  // Expected-minutes padding credit (owner ruling 2026-09-23) — the
  // candidate's own, when the caller resolved it (travel.expectedMinutes);
  // no match/omitted falls back to the window length (zero padding, legacy
  // gap). Every existing stop's own credit is resolved below per row.
  const candidateWindowMinutes = candEnd - candStart;
  const candidate = {
    startMin: candStart, endMin: candEnd, lat: coordNum(travel?.lat), lng: coordNum(travel?.lng),
    windowMinutes: candidateWindowMinutes,
    expectedMinutes: Number.isFinite(travel?.expectedMinutes)
      ? Math.min(travel.expectedMinutes, candidateWindowMinutes)
      : candidateWindowMinutes,
  };
  await ensureCatalogLoaded(db);

  const query = db('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .where('scheduled_services.scheduled_date', String(date).split('T')[0])
    .whereNotIn('scheduled_services.status', excludeStatuses)
    .where(bookedVisitOrLiveHold)
    .whereNotNull('scheduled_services.window_start');
  excludeHeld(query, 'scheduled_services');
  if (excludeIds.length) query.whereNotIn('scheduled_services.id', excludeIds);
  if (scopeTechId) applyTechScope(query, 'scheduled_services.technician_id', scopeTechId);
  if (excludeCustomerId) {
    query.where((q) => {
      q.whereNull('scheduled_services.customer_id').orWhereNot('scheduled_services.customer_id', excludeCustomerId);
    });
  }
  if (!includeHolds) {
    query.where((q) => {
      q.whereNotNull('scheduled_services.customer_id').orWhereNull('scheduled_services.reservation_expires_at');
    });
  }
  const rows = await query
    .select(...CONFLICT_COLUMNS.map((c) => `scheduled_services.${c}`), ...SIZING_STOP_COLUMNS.map((c) => `scheduled_services.${c}`), ...guardedCoordSelects(db))
    .orderBy('scheduled_services.window_start', 'asc');
  if (!Array.isArray(rows)) return [];

  const rampMap = await loadRowRampMap(db, rows, travel, technicianId);
  applyCandidateRampMinutes(candidate, travel, rampMap, candidateWindowMinutes, technicianId);
  await require('../property-sizing-sync').attachPropertySizing(db, rows);

  const stopExpectedMinutes = stopCreditResolver(rows);

  const stops = [];
  for (const row of occupiedRows(rows)) {
    const startMin = timeToMinutes(row.window_start);
    if (startMin == null) continue;
    const explicitEnd = timeToMinutes(row.window_end);
    const durationMin = Number(row.estimated_duration_minutes) > 0
      ? Number(row.estimated_duration_minutes)
      : DEFAULT_DURATION_MINUTES;
    const endMin = row.endMin ?? (explicitEnd != null ? explicitEnd : startMin + durationMin);
    stops.push({
      startMin,
      endMin,
      lat: row.lat,
      lng: row.lng,
      // A live hold never shadows a committed neighbour (travel-gap.js).
      hold: row.reservation_expires_at != null && row.customer_id == null,
      // Expected-minutes padding credit for THIS row (owner ruling
      // 2026-09-23) — service_key_snapshot first, else services.name =
      // service_type; no match falls back to the window length.
      windowMinutes: endMin - startMin,
      expectedMinutes: stopExpectedMinutes(row, endMin - startMin) + rampFromMap(rampMap, row.technician_id),
      row,
    });
  }
  const conflicts = await resolveTravelConflicts({
    db, date, windowStart, windowEnd, candidateWindowMinutes, technicianId, excludeIds, travel, candidate, stops,
  });
  const reasonByRow = new Map(conflicts.map(({ stop, reason }) => [stop.row.id, reason]));
  // Query order (window_start asc), not conflict order.
  return rows.filter((row) => reasonByRow.has(row.id)).map((row) => ({ ...row, conflict_reason: reasonByRow.get(row.id) }));
}

// listOccupiedWindows' hold filter: the offer side's unexpired-hold rule, or
// (includeClaimedReservations) every visit staff have booked too.
function occupiedHoldFilter(includeClaimedReservations, column) {
  if (includeClaimedReservations) return bookedVisitOrLiveHold;
  return (q) => {
    q.whereNull(column)
      .orWhereRaw(`${column} > NOW()`);
  };
}

/**
 * Offer builders load rows across [dateFrom, dateTo] for JS-side overlap
 * filtering. They filter by the hold timestamp. Reservation and confirmation
 * recheck the selected date and also count visits staff have already booked.
 * Returns rows with a normalized `date` ('YYYY-MM-DD') plus `startMin` /
 * `endMin` (minutes from midnight, window_end defaulted from
 * estimated_duration_minutes or 60 — same fallback as the SQL predicate).
 * withCoords:true adds the divergence-guarded `lat`/`lng` (customers LEFT
 * JOIN) so offer builders can apply the travel-gap rule; default false keeps
 * the legacy query byte for byte.
 * includeClaimedReservations:true also counts every visit staff have booked,
 * one that keeps an old hold timestamp too (bookedVisitOrLiveHold, the commit
 * side's rule), for a read that must never show booked time as free (the
 * day-replan route check). Unset keeps the hold-timestamp filter.
 */
async function queryOccupiedWindowRows({
  db,
  dateFrom,
  dateTo,
  excludeIds,
  excludeStatuses,
  withCoords,
  includeClaimedReservations,
  noCustomerReads,
}) {
  if (withCoords && !noCustomerReads) {
    const query = db('scheduled_services')
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .whereBetween('scheduled_services.scheduled_date', [dateFrom, dateTo])
      .whereNotIn('scheduled_services.status', excludeStatuses)
      .where(occupiedHoldFilter(includeClaimedReservations, 'scheduled_services.reservation_expires_at'))
      .whereNotNull('scheduled_services.window_start');
    excludeHeld(query, 'scheduled_services');
    if (excludeIds.length) query.whereNotIn('scheduled_services.id', excludeIds);
    return query.select(...CONFLICT_COLUMNS.map((c) => `scheduled_services.${c}`), ...SIZING_STOP_COLUMNS.map((c) => `scheduled_services.${c}`), ...guardedCoordSelects(db));
  }
  const query = db('scheduled_services')
    .whereBetween('scheduled_date', [dateFrom, dateTo])
    .whereNotIn('status', excludeStatuses)
    .where(occupiedHoldFilter(includeClaimedReservations, 'reservation_expires_at'))
    // Windowless placeholder rows are inert to conflicts (see header).
    .whereNotNull('window_start');
  excludeHeld(query, 'scheduled_services');
  if (excludeIds.length) query.whereNotIn('id', excludeIds);
  if (withCoords) return query.select([...CONFLICT_COLUMNS, 'lat', 'lng']);
  return query.select(CONFLICT_COLUMNS);
}

async function listOccupiedWindows({
  db = defaultDb,
  dateFrom,
  dateTo,
  excludeServiceIds = [],
  excludeStatuses = DEFAULT_EXCLUDE_STATUSES,
  withCoords = false,
  includeClaimedReservations,
  noCustomerReads = false,
} = {}) {
  if (!dateFrom || !dateTo) return [];
  const excludeIds = (excludeServiceIds || []).filter(Boolean).map(String);

  const rows = await queryOccupiedWindowRows({
    db, dateFrom, dateTo, excludeIds, excludeStatuses, withCoords, includeClaimedReservations, noCustomerReads,
  });
  if (!Array.isArray(rows)) return [];

  // The offer-side travel mirrors (withCoords) need each stop's own
  // expected-minutes credit — the same one the commit probe credits — or
  // the mirror refuses a packed-after-stop start the commit would accept
  // (push-audit P1). The dark (coordless) path keeps its statement set.
  let rampMap = null;
  let stopExpectedMinutes = null;
  if (withCoords) {
    await ensureCatalogLoaded(db);
    if (!noCustomerReads) {
      await require('../property-sizing-sync').attachPropertySizing(db, rows);
    }
    rampMap = await loadRowRampMap(db, rows);
    stopExpectedMinutes = stopCreditResolver(rows);
  }

  const out = [];
  for (const row of occupiedRows(rows)) {
    const startMin = timeToMinutes(row.window_start);
    if (startMin == null) continue;
    const endMin = timeToMinutes(row.window_end);
    const durationMin = Number.isFinite(Number(row.estimated_duration_minutes)) && Number(row.estimated_duration_minutes) > 0
      ? Number(row.estimated_duration_minutes)
      : DEFAULT_DURATION_MINUTES;
    const effectiveEnd = row.endMin ?? (endMin != null ? endMin : startMin + durationMin);
    out.push({
      ...row,
      date: normalizeDate(row.scheduled_date),
      startMin,
      endMin: effectiveEnd,
      ...(stopExpectedMinutes ? {
        windowMinutes: effectiveEnd - startMin,
        expectedMinutes: stopExpectedMinutes(row, effectiveEnd - startMin) + rampFromMap(rampMap, row.technician_id),
        // A live hold never shadows a committed neighbour (travel-gap.js).
        hold: row.reservation_expires_at != null && row.customer_id == null,
      } : {}),
    });
  }
  // Live make-room destinations (mode on), the offer side of the commit probe's rule: an hour a live chain still needs
  // is never offered only for its commit to refuse it. Coordless, so the travel rule gives them its fixed buffer only.
  for (const dest of await liveMakeRoomDestinations(db, { dateFrom, dateTo, excludeIds, excludeStatuses })) {
    const minutes = dest.endMin - dest.startMin;
    out.push({
      ...dest.row,
      date: dest.date,
      startMin: dest.startMin,
      endMin: dest.endMin,
      ...(withCoords ? { lat: null, lng: null, windowMinutes: minutes, expectedMinutes: minutes, hold: true } : {}),
    });
  }
  return out;
}

function timeToMinutes(value) {
  if (value == null || value === '') return null;
  const [h, m] = String(value).split(':').map(Number);
  if (!Number.isFinite(h)) return null;
  return h * 60 + (Number.isFinite(m) ? m : 0);
}

function normalizeDate(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.split('T')[0];
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value);
}

// Half-open interval overlap — identical semantics to the SQL predicate
// (start < otherEnd AND end > otherStart), so back-to-back windows touch
// without clashing.
function windowsOverlap(aStartMin, aEndMin, bStartMin, bEndMin) {
  return aStartMin < bEndMin && aEndMin > bStartMin;
}

module.exports = {
  INTERVIEW_BLOCKING_STATUSES, INTERVIEW_SLOT_MINUTES, INTERVIEW_BUFFER_MINUTES,
  findConflictingVisits,
  findInterviewConflicts,
  listOccupiedWindows,
  windowsOverlap,
  occupiedRows,
  stopCreditResolver,
  acquireOccupancyLock,
  acquireOccupancyLocks,
  tryAcquireOccupancyLock,
  fenceBookingDay,
  CALL_BOOKING_FENCE_WAIT_MS,
  DEFAULT_DURATION_MINUTES,
  DEFAULT_EXCLUDE_STATUSES,
  _internals: { timeToMinutes, normalizeDate, occupancyLockKey },
};
// Own lines (not in the shared list above) so concurrent edits to that list never conflict.
module.exports.techScopedConfirmActive = techScopedConfirmActive;
module.exports.applyTechScope = applyTechScope;
