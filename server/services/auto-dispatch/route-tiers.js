/**
 * ROUTE-TIERS — tiered move-radius rules for auto-dispatch day-moves.
 *
 * Replaces the flat 14-day lock with a tier ladder over "days until the
 * appointment" (owner-approved 2026-08-13), ACTIVE ONLY while
 * GATE_ROUTE_TIERS is on (config.routeTiersEnabled). Gate off = the legacy
 * flat-lock behavior, byte for byte (see tests/route-tiers-gate-off).
 *
 *   Tier 1  >= 14 days out   day-moves allowed, radius ±5 days
 *   Tier 2  7–13 days out    day-moves allowed, radius ±3 days
 *   Tier 3  < 7 days out     NO day-moves (intra-day reorder only —
 *                            services/route-reorder.js owns that band)
 *   Frozen  < 72h OR the 72-hour reminder was already SENT — nothing touches
 *           the visit. The reminder is the HARD gate, not the clock: the 72h
 *           SMS promises "{day} at {time}", so once it went out the promise
 *           must hold.
 *
 * Safety rails carried here:
 *   - Cumulative drift budget: every candidate date must stay within ±5 days
 *     of the visit's recurrence ANCHOR (the date the series originally gave
 *     it), shared across tiers — a tier-2 move can only spend what tier 1
 *     left. Anchor derivation (existing data, no new columns), CUMULATIVE
 *     across every durable auto-move record so a lost best-effort stamp can
 *     never reset the budget (codex pre-push P1):
 *       1. reschedule_log rows written INSIDE the rebooker's move
 *          transaction with the auto-dispatch writer signature
 *          (reason_code='auto_dispatch' AND initiated_by='auto_dispatch') —
 *          atomic with the move itself, the primary source;
 *       2. auto_dispatch_audit_logs action='changed' rows (append-only);
 *       3. the auto_dispatch_change_count stamp.
 *     Anchor = the EARLIEST recorded pre-move date across 1+2. No evidence
 *     anywhere → the current scheduled_date IS the anchor (never moved).
 *     change_count > 0 with no dated evidence, or an unreadable evidence
 *     query → anchor UNKNOWN → NO MOVE (fail closed — never guess a budget).
 *     Re-dated by anything else (owner 2026-10-22, auto-dispatch audit D2:
 *     "the new date becomes the planned date"): a person, a script or another automatic mover that put the
 *     visit on a new date after an auto move restarts the budget at that
 *     date (redateRestart), instead of leaving it measured from a date the
 *     visit no longer keeps — which blocks every day move (DRIFT_ANCHOR_STALE)
 *     or pulls the visit back toward the old date. Read from source 1 alone.
 *   - Destination legality: no move may LAND a visit under
 *     MIN_DESTINATION_DAYS_OUT (5) days from today. Moving later is always
 *     fine; moving earlier only while the destination stays >= 5 days away.
 *   - Reminder freeze is FAIL CLOSED: if the reminder-sent status cannot be
 *     read for a visit, the visit is treated as frozen.
 *
 * Writer signature for the reminder freeze (verified against
 * services/appointment-reminders.js + migration 20260401000078):
 *   appointment_reminders.reminder_72h_sent = true on the row whose
 *   scheduled_service_id = the visit (UNIQUE — at most one row per visit).
 *   The night passes (owner 2026-11-03) read reminder_24h_sent instead,
 *   the same way, for the night passes only (`loadReminderFreeze(..., { lock24h })`);
 *   every other caller keeps reminder_72h_sent.
 *   suppressed_by_sibling=true rows are non-delivering placeholders (their
 *   flags are pre-set true at insert and never mean a send); for those the
 *   OWNER row for the same (customer_id, appointment_time) slot carries the
 *   real flag — its send covers the merged label, so it freezes the sibling
 *   visit too. windows_preclosed=true implies suppressed_by_sibling=true
 *   (migration 20260720000000 invariant), so one predicate covers both.
 */
const { toDateStr, shiftDateStr } = require('./dates');

// An audit 'changed' row and its move's atomic reschedule_log row land
// seconds apart (prod 2026-10-22: 347 of 347 pairs within 3 s).
const MOVE_PAIR_WINDOW_MS = 10 * 60 * 1000;

// Tier ladder (owner-ruled constants — not env-tunable on purpose; the gate is
// the kill switch, the ladder itself is the approved policy).
const TIER1_MIN_DAYS_OUT = 14;
const TIER1_RADIUS_DAYS = 5;
const TIER2_MIN_DAYS_OUT = 7;
const TIER2_RADIUS_DAYS = 3;
const DRIFT_BUDGET_DAYS = 5;
const MIN_DESTINATION_DAYS_OUT = 5;
const FREEZE_HOURS = 72;
// Owner 2026-11-03 ("bring the 24 hr in and remove the 72 hr"): the night
// passes' lock moves to the 24-hour reminder. The constants above and below are
// the 09-25 rule (72 h clock, 72.25 h band, the 72-hour reminder's sent flag),
// still read by callers that do not pass `lock24h` (the staff rebooker). The
// night passes read these instead:
// the clock freeze is 24 h, the reminder-claimable band is the 24-hour leg's
// 24.25 h (appointment-reminders.js: `hoursUntil <= 24.25`), and a sent
// 24-hour reminder is what freezes. The 72-hour reminder locks nothing.
const FREEZE_HOURS_24H = 24;
// The reminder cron's own delivery band (appointment-reminders.js: the 72h
// branch delivers while hoursUntil <= 72.25; the 24h branch below that). A
// reminder ROW whose appointment_time is inside this band is CLAIMABLE by the
// sender — it can be mid-send (SMS out, sent-flag not yet written), so the
// sent-flag alone cannot prove "no reminder went out". Freezing every visit
// whose row sits inside the band covers the send-before-flag interval.
// Recurring-series deferral also shares the customer-comms lock with delivery:
// its freeze read cannot race a sender as the clock enters this band.
const REMINDER_SENDABLE_HOURS = 72.25;
const REMINDER_SENDABLE_HOURS_24H = 24.25;

/** The clock freeze, in hours, for a night pass. The night passes pass `lock24h`
 *  true (owner 2026-11-03). */
function freezeHoursFor(lock24h) {
  return lock24h === true ? FREEZE_HOURS_24H : FREEZE_HOURS;
}

/** The reminder-claimable band, in hours, for a night pass (see above). */
function sendableHoursFor(lock24h) {
  return lock24h === true ? REMINDER_SENDABLE_HOURS_24H : REMINDER_SENDABLE_HOURS;
}

/** Whole calendar days from `fromStr` to `toStr` (YYYY-MM-DD each), UTC-noon
 *  anchored so DST seams can't roll the count. null on unparseable input. */
function daysBetween(fromStr, toStr) {
  if (!fromStr || !toStr) return null;
  const a = new Date(`${String(fromStr).split('T')[0]}T12:00:00Z`);
  const b = new Date(`${String(toStr).split('T')[0]}T12:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/** Allowed day-move radius for a visit `daysOut` days from today. 0 = no day-moves. */
function tierRadiusForDaysOut(daysOut) {
  if (!Number.isFinite(daysOut)) return 0;
  if (daysOut >= TIER1_MIN_DAYS_OUT) return TIER1_RADIUS_DAYS;
  if (daysOut >= TIER2_MIN_DAYS_OUT) return TIER2_RADIUS_DAYS;
  return 0;
}

/**
 * The candidate-date window a tiered move may search: the INTERSECTION of
 *   [orig - radius, orig + radius]      (tier radius, from the CURRENT date)
 *   [anchor - 5, anchor + 5]            (cumulative drift budget)
 *   [today + 5, ∞)                      (destination legality floor)
 * Returns { dateFrom, dateTo } or null when the intersection is empty.
 */
function tierMoveWindow({ origDate, anchorDate, today, radius }) {
  const orig = toDateStr(origDate);
  const anchor = toDateStr(anchorDate);
  if (!orig || !anchor || !today || !radius) return null;
  const floor = shiftDateStr(today, MIN_DESTINATION_DAYS_OUT);
  let dateFrom = shiftDateStr(orig, -radius);
  const anchorFrom = shiftDateStr(anchor, -DRIFT_BUDGET_DAYS);
  if (anchorFrom > dateFrom) dateFrom = anchorFrom;
  if (floor > dateFrom) dateFrom = floor;
  let dateTo = shiftDateStr(orig, radius);
  const anchorTo = shiftDateStr(anchor, DRIFT_BUDGET_DAYS);
  if (anchorTo < dateTo) dateTo = anchorTo;
  if (dateFrom > dateTo) return null;
  return { dateFrom, dateTo };
}

/**
 * Bulk-load durable auto-move evidence for ALL loaded services (never keyed
 * off the best-effort change_count stamp alone — a stamp that failed after a
 * committed move would otherwise reset the anchor and un-spend the drift
 * budget). Returns Map<serviceId, earliest 'YYYY-MM-DD' pre-move date>; a
 * service ABSENT from the map has no recorded auto-move. On query failure
 * returns null (callers must treat EVERY visit as anchor-unknown → no move;
 * fail closed). The map also carries `redates` (toolMoveChains), which
 * resolveAnchor reads.
 */
async function loadAnchorMap(db, serviceIds) {
  const map = new Map();
  if (!serviceIds || serviceIds.length === 0) return map;
  try {
    // Two durable sources, merged by TIMESTAMP: the anchor is the pre-move
    // date of the chronologically EARLIEST record across BOTH — never
    // source-priority, which could let a later reschedule_log row shadow an
    // earlier audit record and quietly restore spent drift budget.
    //   1. reschedule_log rows the rebooker writes INSIDE the move
    //      transaction — strict auto-dispatch writer signature on both cols.
    //   2. the append-only auto_dispatch_audit_logs 'changed' trail.
    const moveRows = await db('reschedule_log')
      .whereIn('scheduled_service_id', serviceIds)
      .where('reason_code', 'auto_dispatch')
      .where('initiated_by', 'auto_dispatch')
      .orderBy('created_at', 'asc')
      .select('scheduled_service_id', 'original_date', 'new_date', 'created_at');
    const auditRows = await db('auto_dispatch_audit_logs')
      .whereIn('scheduled_service_id', serviceIds)
      .where('action', 'changed')
      .orderBy('created_at', 'asc')
      .select('scheduled_service_id', 'old_scheduled_date', 'new_scheduled_date', 'created_at');

    const earliestAt = new Map(); // sid -> timestamp of the record backing map's date
    const consider = (sid, dateVal, createdAt) => {
      const d = toDateStr(dateVal);
      if (!sid || !d) return;
      const at = new Date(createdAt || 0).getTime();
      const prev = earliestAt.get(sid);
      if (prev === undefined || at < prev) {
        earliestAt.set(sid, at);
        map.set(sid, d);
      }
    };
    for (const r of moveRows) consider(r.scheduled_service_id, r.original_date, r.created_at);
    for (const r of auditRows) consider(r.scheduled_service_id, r.old_scheduled_date, r.created_at);
    map.redates = toolMoveChains(moveRows, auditRows);
    return map;
  } catch (_) {
    return null; // fail closed upstream
  }
}

/**
 * Each visit's chain of auto moves (D2), from source 1 alone: the rebooker
 * writes that row inside every auto-dispatch move's own transaction, so the
 * chain has no gap; the audit trail is best-effort (a row can be lost) and
 * must never make a gap look like a re-date. Per service id:
 *   lastTo  — the date the newest auto move left the visit on;
 *   restart — the origin of the newest auto move that did not start where
 *             the move before it left the visit (re-dated in between), else null;
 *   unknown — a row without a readable date, or an audit move with no
 *             source-1 row of its own: the chain is incomplete, so no restart
 *             (resolveAnchor keeps the earliest date — never guess a budget).
 */
function toolMoveChains(moveRows, auditRows) {
  const chains = new Map();
  const moves = new Map(); // sid -> its source-1 moves, for the audit pairing below
  for (const r of moveRows) {
    const sid = r.scheduled_service_id;
    if (!sid) continue;
    const from = toDateStr(r.original_date);
    const to = toDateStr(r.new_date);
    moves.set(sid, [...(moves.get(sid) || []), { at: new Date(r.created_at || 0).getTime(), from, to, paired: false }]);
    const chain = chains.get(sid);
    if (chain && chain.unknown) continue;
    if (!from || !to) chains.set(sid, { unknown: true });
    else if (!chain) chains.set(sid, { restart: null, lastTo: to });
    else {
      if (from !== chain.lastTo) chain.restart = from;
      chain.lastTo = to;
    }
  }
  // Each audit move pairs with ONE source-1 row of its own: unused, inside
  // the window, with the same dates (the nearest one). An audit move left
  // without one is a move the chain misses (Codex #6481 r1).
  for (const r of auditRows) {
    const sid = r.scheduled_service_id;
    if (!sid) continue;
    const at = new Date(r.created_at || 0).getTime();
    const from = toDateStr(r.old_scheduled_date);
    const to = toDateStr(r.new_scheduled_date);
    const match = (moves.get(sid) || [])
      .filter((m) => from && to && !m.paired && m.from === from && m.to === to && Math.abs(m.at - at) <= MOVE_PAIR_WINDOW_MS)
      .sort((x, y) => Math.abs(x.at - at) - Math.abs(y.at - at))[0];
    if (match) match.paired = true;
    else chains.set(sid, { unknown: true });
  }
  return chains;
}

/**
 * The date a re-date auto-dispatch did not make restarted the drift budget
 * at (D2), or null: the visit's current date when it is no longer where the
 * newest auto move left it, else the chain's own restart. Null for a visit no
 * auto move touched, or for an incomplete chain. A staff re-date no longer holds the visit (owner 2026-11-22,
 * eligibility.js isPersonPlacedVisit holds only the asked time, a Waves Assessment, or the staff lock box); a flex move of
 * such a visit still stays inside its band around both its current date and its anchor (flex-tier.flexTierMoveWindow).
 */
function redateRestart(service, anchorMap) {
  const chain = anchorMap.redates && anchorMap.redates.get(service.id);
  if (!chain || chain.unknown) return null;
  const current = toDateStr(service.scheduled_date);
  if (current && current !== chain.lastTo) return current;
  return chain.restart;
}

/** Resolve one visit's anchor date, or null when unknown (→ no move). */
function resolveAnchor(service, anchorMap) {
  if (!anchorMap) return null; // bulk load failed — unknown for everyone, fail closed
  const evidenced = anchorMap.get(service.id);
  if (evidenced) return redateRestart(service, anchorMap) || evidenced; // earliest durable pre-move date, or D2's restart
  // change_count says moved but no durable record carries the original date —
  // inconsistent history, never guess a budget.
  if ((service.auto_dispatch_change_count || 0) > 0) return null;
  return toDateStr(service.scheduled_date); // never moved — its date IS the anchor
}

/**
 * Bulk reminder-freeze lookup for a set of scheduled_service ids.
 *
 * `freezeHours` is the claimable-band width the caller wants enforced —
 * defaults to REMINDER_SENDABLE_HOURS (route-tiers' own 72.25h band).
 * GATE_AUTO_DISPATCH_FLEX_TIER passes its own, tighter 73h
 * (flex-tier.js's FLEX_TIER_FREEZE_HOURS), which fully covers 72.25h, so a
 * visit still claimable by the reminder sender is always caught either way.
 *
 * `opts.lock24h` (owner 2026-11-03) is the night passes'
 * opt-in, never the default: the sent flag read is reminder_24h_sent (not
 * reminder_72h_sent), and with no explicit `freezeHours` the band is the
 * 24-hour leg's 24.25h. The flex tier passes its own 25h with it. Callers
 * that do not pass it (rebooker's staff series moves) keep the 72-hour
 * behavior, byte for byte.
 *
 * `opts.toldLock` (owner 2026-11-05 "D1 a") only counts
 * together with `lock24h`; the night passes always pass both: a night tool never changes a time the customer was
 * already told, so a visit whose latest promise has a known slot (the
 * no-show detector's record of what really went out, auto-dispatch/told-visits.js)
 * is frozen too, whatever the band. reminder_72h_sent is not read for this: the
 * sender also sets it when the 72-hour reminder was skipped. A promise with an
 * unknown window does not freeze here. One bulk read; a failure is `failed: true`.
 * Callers that do not pass it are unchanged, byte for byte (route-reorder's
 * 4:20 pass, the rebooker).
 *
 * `opts.anyPromise` (GATE_DAY_ONLY_PROMISE, owner 2026-11-05 "D1 a") is honored only when `toldLock` is: ANY
 * resolved promise then freezes the visit, a day-only one or an unknown window too, because this tool moves
 * DATES and a customer told only the day was still told that day.
 *
 * Returns { failed, frozen:Set<id> }:
 *   failed=true  → the status could not be read; callers MUST treat EVERY
 *                  visit as frozen (fail closed).
 *   frozen       → ids whose reminder is recorded as sent (directly, or via
 *                  the owning sibling row for the same appointment slot), or
 *                  whose appointment sits inside `freezeHours` of `now`.
 */
const SENDABLE_OWNER_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site']);
const normBucketAddr = (v) => String(v || '').trim().toLowerCase();
const normBucketZip = (v) => String(v || '').trim().slice(0, 5);

function reminderSlotKey(row) {
  if (!row || row.customer_id == null || !row.appointment_time) return null;
  const t = new Date(row.appointment_time).getTime();
  return Number.isNaN(t) ? null : `${row.customer_id}:${t}`;
}

/** Mirrors appointment-reminders.js sameReminderBucketExpr (same tech + same property or street/zip). */
function sameReminderBucket(targetSvc, ownerSvc) {
  if (!targetSvc || !ownerSvc) return false;
  if ((targetSvc.technician_id ?? null) !== (ownerSvc.technician_id ?? null)) return false;
  if (targetSvc.property_id != null || ownerSvc.property_id != null) {
    return (targetSvc.property_id ?? null) === (ownerSvc.property_id ?? null);
  }
  return normBucketAddr(targetSvc.service_address_line1) === normBucketAddr(ownerSvc.service_address_line1)
    && normBucketAddr(targetSvc.service_address_line2) === normBucketAddr(ownerSvc.service_address_line2)
    && normBucketZip(targetSvc.service_address_zip) === normBucketZip(ownerSvc.service_address_zip);
}

function ownerMatchesBucket(owner, targetSvc, svcById) {
  if (owner.scheduled_service_id == null) return true;
  return sameReminderBucket(targetSvc, svcById.get(String(owner.scheduled_service_id)));
}

function ownerCanDeliver(owner, svcById, visitHold) {
  if (owner.cancelled === true || owner.windows_preclosed === true) return false;
  if (owner.scheduled_service_id == null) return true;
  const svc = svcById.get(String(owner.scheduled_service_id));
  return Boolean(svc && !visitHold.rowIsHeld(svc) && SENDABLE_OWNER_STATUSES.has(svc.status));
}

async function addSuppressedSent24h(conn, suppressed, sent) {
  const visitHold = require('../visit-hold');
  const targetSlots = new Set(suppressed.map((r) => reminderSlotKey(r)).filter(Boolean));
  const customerIds = [...new Set(suppressed.map((r) => r.customer_id).filter((id) => id != null))];
  const apptTimes = [...new Set(suppressed.map((r) => r.appointment_time).filter(Boolean))];
  const rawOwners = customerIds.length && apptTimes.length
    ? await conn('appointment_reminders')
      .whereIn('customer_id', customerIds)
      .whereIn('appointment_time', apptTimes)
      .where('suppressed_by_sibling', false)
      .select('scheduled_service_id', 'customer_id', 'appointment_time', 'reminder_24h_sent', 'cancelled', 'windows_preclosed')
    : [];
  const owners = (rawOwners || []).filter((o) => targetSlots.has(reminderSlotKey(o)));
  const svcIds = [...new Set([
    ...suppressed.map((r) => r.scheduled_service_id),
    ...owners.map((o) => o.scheduled_service_id),
  ].filter((id) => id != null))];
  const svcRows = svcIds.length
    ? await conn('scheduled_services').whereIn('id', svcIds)
      .select('id', 'status', 'technician_id', 'property_id', 'service_address_line1', 'service_address_line2', 'service_address_zip', ...visitHold.heldColumn())
    : [];
  const svcById = new Map((svcRows || []).map((s) => [String(s.id), s]));
  const ownersBySlot = new Map();
  for (const o of owners) {
    const key = reminderSlotKey(o);
    if (!ownersBySlot.has(key)) ownersBySlot.set(key, []);
    ownersBySlot.get(key).push(o);
  }
  for (const r of suppressed) {
    const key = reminderSlotKey(r);
    const targetSvc = svcById.get(String(r.scheduled_service_id));
    const bucketOwners = (key ? ownersBySlot.get(key) || [] : []).filter((o) => ownerMatchesBucket(o, targetSvc, svcById));
    const anySent = bucketOwners.some((o) => o.reminder_24h_sent === true);
    const anyDeliverable = bucketOwners.some((o) => ownerCanDeliver(o, svcById, visitHold));
    if (anySent || (!anyDeliverable && r.reminder_24h_sent === true)) sent.add(r.scheduled_service_id);
  }
}

/** Shared 24h reminder-sent lookup: resolves suppressed placeholders via their active same-bucket owner; fails closed on orphans. */
async function loadSentReminder24hIds(conn, serviceIds) {
  if (!serviceIds || serviceIds.length === 0) return new Set();
  const rows = await conn('appointment_reminders')
    .whereIn('scheduled_service_id', serviceIds)
    .select('scheduled_service_id', 'customer_id', 'appointment_time', 'reminder_24h_sent', 'suppressed_by_sibling');
  const sent = new Set();
  const suppressed = [];
  for (const r of rows || []) {
    if (r.suppressed_by_sibling === true) suppressed.push(r);
    else if (r.reminder_24h_sent === true) sent.add(r.scheduled_service_id);
  }
  if (suppressed.length) await addSuppressedSent24h(conn, suppressed, sent);
  return sent;
}

async function addSuppressedSent72h(conn, suppressed, frozen) {
  const customerIds = [...new Set(suppressed.map((r) => r.customer_id).filter(Boolean))];
  const owners = await conn('appointment_reminders')
    .whereIn('customer_id', customerIds)
    .where('suppressed_by_sibling', false)
    .where('reminder_72h_sent', true)
    .select('customer_id', 'appointment_time');
  const sentSlots = new Set(owners.map((o) => reminderSlotKey(o)).filter(Boolean));
  for (const r of suppressed) {
    if (sentSlots.has(reminderSlotKey(r))) frozen.add(r.scheduled_service_id);
  }
}

async function loadReminderFreeze(db, serviceIds, now = new Date(), freezeHours, opts = {}) {
  if (!serviceIds || serviceIds.length === 0) return { failed: false, frozen: new Set() };
  const lock24h = !!opts && opts.lock24h === true;
  const sentColumn = lock24h ? 'reminder_24h_sent' : 'reminder_72h_sent';
  const toldLock = lock24h && opts.toldLock === true;
  const bandHours = freezeHours === undefined ? sendableHoursFor(lock24h) : freezeHours;
  try {
    const rows = await db('appointment_reminders')
      .whereIn('scheduled_service_id', serviceIds)
      .select('scheduled_service_id', 'customer_id', 'appointment_time',
        sentColumn, 'suppressed_by_sibling');

    // Inside the sender's claimable band ⇒ frozen regardless of flag (the row
    // may be mid-send). Unparseable appointment_time ⇒ frozen (fail closed).
    //
    // Timezone note (do not "fix" to AT TIME ZONE): appointment_time is
    // timestamptz (knex `t.timestamp()` defaults useTz=true on pg — migration
    // 20260401000078), so the driver hands back an absolute instant. More
    // load-bearing still: this arithmetic deliberately MIRRORS the sender's
    // own boundary math (appointment-reminders reminder72hStillReachable /
    // reminderFlagsCoveredByNotice: `new Date(appointment_time).getTime() -
    // now`), bit for bit — both sides must draw the band in the same frame.
    const inSendableBand = (apptTime) => {
      const t = new Date(apptTime).getTime();
      if (Number.isNaN(t)) return true;
      // Inclusive <=, matching the sender's own `hoursUntil <= 72.25` — at
      // the exact boundary the sender may still claim the row, so the visit
      // must already be frozen.
      return t - now.getTime() <= bandHours * 3600000;
    };

    const frozen = new Set();
    const suppressed = [];
    for (const r of rows) {
      if (inSendableBand(r.appointment_time)) {
        frozen.add(r.scheduled_service_id);
      } else if (r.suppressed_by_sibling === true) {
        // Placeholder — its own flags never mean a send. The slot's OWNER row
        // (checked below) decides.
        suppressed.push(r);
      } else if (r[sentColumn] === true) {
        frozen.add(r.scheduled_service_id);
      }
    }

    if (suppressed.length) {
      await (lock24h ? addSuppressedSent24h : addSuppressedSent72h)(db, suppressed, frozen);
    }

    if (toldLock) {
      const told = await require('./told-visits').loadToldVisitIds(db, serviceIds, now, ...(opts.anyPromise === true ? [{ anyPromise: true }] : []));
      for (const id of told) frozen.add(id);
    }

    return { failed: false, frozen };
  } catch (_) {
    return { failed: true, frozen: new Set() }; // fail closed upstream
  }
}

module.exports = {
  TIER1_MIN_DAYS_OUT,
  TIER1_RADIUS_DAYS,
  TIER2_MIN_DAYS_OUT,
  TIER2_RADIUS_DAYS,
  DRIFT_BUDGET_DAYS,
  MIN_DESTINATION_DAYS_OUT,
  FREEZE_HOURS,
  FREEZE_HOURS_24H,
  REMINDER_SENDABLE_HOURS,
  REMINDER_SENDABLE_HOURS_24H,
  freezeHoursFor,
  sendableHoursFor,
  daysBetween,
  tierRadiusForDaysOut,
  tierMoveWindow,
  loadAnchorMap,
  resolveAnchor,
  loadReminderFreeze,
  loadSentReminder24hIds,
};
