/**
 * Visit status and open loops: the READ-ONLY facts the texting AI was missing
 * in the 2026-09-30 blind bake-off (lateness, a passed window, promises we
 * owe, asks the customer is still waiting on). Everything here is already in
 * Postgres; nothing writes, nothing sends. (A missed-visit fact was split out of
 * PR #5499 into its own PR, owner 10-02.)
 *
 * No visit note: scheduled_services.notes is staff/booking scratch (booking
 * notes, office remarks, access details) and only sometimes the tech's own
 * text, so it never feeds a customer-facing prompt from here (PR #5499 r1).
 *
 * context-aggregator attaches the result as `context.visitLoops`. Every field
 * is nullable / an empty array, and every query is isolated: a failure yields
 * that one field null (or []) and a warn log, never a throw, so a broken
 * dispatch table can never take the whole customer context down with it.
 *
 * Interpretation notes (the drafter decides what to say, not this module):
 *  - "today's visits" = the customer's live rows dated today (ET), plus
 *    yesterday's while their window still runs past midnight. Late-alert and
 *    passed-window facts are about those occurrences only.
 *  - The window judged "passed" is the CUSTOMER-FACING one (window_start plus
 *    the standard arrival window, exactly what deriveWindow quotes), not the
 *    internal job block in window_end: calling a 9-11 visit "late" at 10:15
 *    because dispatch blocked 60 minutes would contradict what the customer
 *    was told. window_end is the fallback only when there is no start.
 *  - Call promises are read whatever GATE_CALL_COMMITMENTS says: it is a WRITE
 *    gate, and promises recorded while it was on stay owed after a rollback
 *    (admin-call-recordings.js reads them ungated too). SMS rows need
 *    smsCommitmentsEnabled(); email rows need GATE_EMAIL_OPERATIONAL_ACTIONS.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, etParts, addETDays } = require('../utils/datetime-et');
const { arrivalWindowRange } = require('../utils/sms-time-format');
const { calendarDay } = require('./live-eta-destination');
const { gateEnvValue } = require('../config/feature-gates');

const DESCRIPTION_MAX = 120;
const LIST_MAX = 5;
const LATE_ALERT_TYPES = ['tech_late', 'unassigned_overdue'];
// A visit nobody has performed or started: the only statuses a "window passed"
// or a "never completed" reading is true of.
const NOT_STARTED_STATUSES = ['pending', 'confirmed'];
// The tracker can lead a lagging status column (customer-lifecycle-guard): a row
// only reads as not-started (past its window) while its tracker is
// unset or still 'scheduled' (never live, complete, cancelled or skipped).
const NOT_STARTED_TRACK_STATES = ['scheduled'];
const trackNotStarted = (state) => state == null || NOT_STARTED_TRACK_STATES.includes(state);

function emptyVisitLoops() {
  return {
    lateAlert: null,
    pastWindow: null,
    missedVisit: null,
    weOwe: [],
    customerWaiting: [],
    // SCHEDULE CHANGES (loadScheduleChanges): null = not read (or the read failed)
    scheduleChanges: null,
  };
}

// Run one field's loader; any failure (a sync throw from a builder, a rejected
// query) becomes the fallback and a warn log.
async function safely(field, fallback, fn) {
  try {
    const value = await fn();
    return value === undefined ? fallback : value;
  } catch (err) {
    logger.warn(`[visit-loops-facts] ${field} unavailable: ${err?.message || err}`);
    return fallback;
  }
}

const clip = (value, max) => {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};
const toDate = (value) => {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};
const parseJson = (value) => {
  if (value == null) return null;
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
  return value;
};
const hhmmToMinutes = (value) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(value || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const nowEtMinutes = (now) => {
  const p = etParts(now);
  return p.hour * 60 + p.minute;
};

// The customer-facing end of the arrival window, in ET minutes since midnight of
// the visit day; a window that crosses midnight (23:00-01:00) ends past 1440.
// Only from window_start's arrival range: window_end is the internal job block,
// never a promised cutoff, so a row without a start has no cutoff at all.
function customerWindowEndMinutes(row) {
  const start = hhmmToMinutes(row.window_start);
  const range = arrivalWindowRange(String(row.window_start || ''));
  const end = range ? hhmmToMinutes(range.split('-')[1]) : null;
  if (end == null || start == null) return null;
  return end < start ? end + 1440 : end;
}

function windowLabel(row, deriveWindow) {
  try {
    const derived = typeof deriveWindow === 'function' ? deriveWindow(row) : null;
    if (derived) return derived;
  } catch { /* fall through to the stored display */ }
  const display = String(row.window_display || '').trim();
  if (display) return display;
  const tw = String(row.time_window || '').trim();
  return tw ? tw.charAt(0).toUpperCase() + tw.slice(1) : null;
}

// ── today's visits ──────────────────────────────────────────────────────────

// The occurrence an alert was raised for, from its own record — or null when it
// records none (reschedules do not resolve alerts, so an unstamped one cannot be
// shown to be about a current slot):
//  - no-show-detector: promised_window.start_at, the IMMUTABLE promise the customer
//    was given — it holds even after an uncommunicated internal move of the row;
//  - tech-late-detector: scheduled_date + window_start, which must still be the
//    row's current schedule (a same-day reschedule leaves the old alert behind).
// Returns { date, startHms }.
const ET_HHMM = { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
// A frozen promised_window is checked against the visit's LATEST delivered promise
// (latest: the latestPromises entry, or undefined when no notice exists): a
// communicated reschedule (a different or unknown start) obsoletes the alert even
// before the detector sweep reconciles it; with no newer notice it stands.
function alertOccurrence(payload, visit, latest) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const promised = toDate(p.promised_window && p.promised_window.start_at);
  if (promised && latest) {
    const current = toDate(latest.start_at);
    if (!current || current.getTime() !== promised.getTime()) return null;
  }
  if (promised) return { date: etDateString(promised), startHms: `${promised.toLocaleTimeString('en-US', ET_HHMM)}:00` };
  if (!p.scheduled_date || !p.window_start) return null;
  if (calendarDay(p.scheduled_date) !== calendarDay(visit.scheduled_date)) return null;
  if (hhmmToMinutes(p.window_start) !== hhmmToMinutes(visit.window_start)) return null;
  return { date: calendarDay(visit.scheduled_date), startHms: String(visit.window_start) };
}

// A delay is only news before arrival: a visit the tracker (or status) shows
// arrived, finished, cancelled or skipped never carries one, even while its other
// column lags.
const PRE_ARRIVAL_STATUSES = ['pending', 'confirmed', 'en_route'];
const PRE_ARRIVAL_TRACK_STATES = ['scheduled', 'en_route'];
const preArrival = (r) => PRE_ARRIVAL_STATUSES.includes(r.status) && (r.track_state == null || PRE_ARRIVAL_TRACK_STATES.includes(r.track_state));
// An alert raised on a grouped member that was since cancelled/skipped speaks for
// the stop's next LIVE member (the detector's representativeOf hand-off, which its
// sweep makes later): read it through that member, same physical stop, lowest id.
const VISIT_COLUMNS = ['id', 'visit_id', 'technician_id', 'status', 'track_state', 'scheduled_date',
  'window_start', 'window_end', 'window_display', 'time_window', 'service_type'];
async function liveRepresentatives(conn, alerts) {
  const { LIVE_STATUSES } = require('./no-show-detector');
  const gone = (r) => !LIVE_STATUSES.includes(r.status) && !ATTENDED_STATUSES.includes(r.status);
  const visitIds = [...new Set(alerts.filter((r) => gone(r) && r.visit_id).map((r) => String(r.visit_id)))];
  if (!visitIds.length) return alerts;
  // never an uncleared street-level hold (never dispatched — the alert query's rule)
  const members = ((await conn('scheduled_services as ss').whereIn('ss.visit_id', visitIds)
    .whereIn('ss.status', PRE_ARRIVAL_STATUSES)
    .whereNotExists(function unclearedAddressHold() { require('./street-level-hold').heldVisitSubquery(this, 'ss'); })
    .select(...VISIT_COLUMNS.map((c) => `ss.${c}`))) || [])
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return alerts.map((alert) => {
    if (!gone(alert) || !alert.visit_id) return alert;
    const next = members.find((m) => String(m.visit_id) === String(alert.visit_id) && m.id !== alert.id && stopKey(m) && stopKey(m) === stopKey(alert));
    return next ? { ...alert, ...next } : alert;
  });
}
// The customer's open delay alerts, read through their visits — not only today's
// schedule: an uncommunicated move can take the row off today while its promised
// window is still today (the no-show detector's promisedIds path). Each alert must
// be for an occurrence live now: today's, or yesterday's still running past midnight.
// `exclude`: the confirmed missed occurrence (MISSED VISIT owns it), left out BEFORE
// an alert is chosen, so a delay on another visit is still reported.
async function loadLateAlert({ conn, deriveWindow, customerId, now, exclude = null }) {
  const alerts = await conn('dispatch_alerts as a')
    .join('scheduled_services as ss', 'ss.id', 'a.job_id')
    .where('ss.customer_id', customerId)
    .whereIn('a.type', LATE_ALERT_TYPES).whereNull('a.resolved_at')
    // an uncleared street-level address hold was never dispatched (the tech-late
    // detector resolves its alert on its next sweep): no delay in the meantime
    .whereNotExists(function unclearedAddressHold() { require('./street-level-hold').heldVisitSubquery(this, 'ss'); })
    // a service record is definitive completion, stop key or not (an unassigned legacy row has none)
    .whereNotExists(function recorded() { this.select(1).from('service_records as sr').whereRaw('sr.scheduled_service_id = ss.id'); })
    .orderBy('a.created_at', 'desc')
    .select('a.type', 'a.severity', 'a.payload', 'ss.id', 'ss.visit_id', 'ss.technician_id', 'ss.status', 'ss.track_state', 'ss.scheduled_date',
      'ss.window_start', 'ss.window_end', 'ss.window_display', 'ss.time_window', 'ss.service_type');
  const today = etDateString(now);
  const yesterday = etDateString(addETDays(now, -1));
  // yesterday's overnight window stays live while its alert is unresolved: a stage-2
  // alert is raised AFTER the window ends, so "window still open" would drop it
  const overnight = (occ) => (customerWindowEndMinutes({ window_start: occ.startHms }) || 0) >= 1440; // a 10 PM–12 AM window counts
  const liveNow = (occ) => occ.date === today || (occ.date === yesterday && overnight(occ));
  // Every applicable alert, newest first; a confirmed delay outranks a tracking
  // gap (a gap is not a must-answer loop, so it must never hide a real delay).
  // a lagging member of a stop whose sibling has already ARRIVED or finished carries
  // no delay (the passed-window stop rule, arrival-only: en route can still be late)
  const resolved = await liveRepresentatives(conn, alerts || []);
  const startedStops = await startedStopKeys(conn, customerId, resolved, { arrivedOnly: true });
  const latest = await stopPromiseMap(conn, resolved, now);
  const applicable = [];
  for (const row of resolved) {
    const key = stopKey(row);
    if (!preArrival(row) || (key && startedStops.has(key))) continue;
    const payload = parseJson(row.payload);
    const occ = alertOccurrence(payload, row, latest.get(String(row.id)));
    if (!occ || !liveNow(occ)) continue;
    if (exclude && exclude.visitId && String(row.id) === exclude.visitId && calendarDay(occ.date) === exclude.date
      && hhmmToMinutes(occ.startHms) === hhmmToMinutes(exclude.windowStart)) continue;
    applicable.push({ row, payload, occ, gap: payload?.evidence === 'missing_tracking' && Number(payload?.stage) !== 2 });
  }
  const chosen = applicable.find((a) => !a.gap) || applicable[0];
  if (!chosen) return null;
  const { row, occ } = chosen;
  return {
    type: row.type,
    severity: row.severity || null,
    // no-show-detector stage 1 (45 min into an open window, no departure) is a
    // tracking gap, not confirmed lateness; its stage 2 (30 min after the promised
    // window ended, no arrival — departed or not) IS a delay. No minutes either
    // way: payload.delay_minutes is frozen at insert and measured from the
    // internal job block, never the customer's promised window.
    missingTracking: chosen.gap,
    visitId: String(row.id),
    windowStart: occ.startHms,
    scheduledDate: occ.date,
    visitType: row.service_type || null,
    windowDisplay: windowLabel({ ...row, window_start: occ.startHms }, deriveWindow),
  };
}

// One physical stop = the same tech, day, customer and window start (the sibling
// group stops-ahead.js uses): a lagging row is not "passed" when a sibling is
// already underway or done.
// A visit group's own id when it has one; otherwise the (tech, day, window) tuple —
// but only when all three are known: a row that can't be shown to share a stop
// (unassigned, windowless) never collapses into another (null = no sibling).
// The visit group scoped by tech and day (a frozen member keeps its visit_id after a
// same-day reassignment, so visit_id alone would join two physical stops — the
// admin-schedule membership rule, null-safe: two unassigned members of one visit
// share it); otherwise the (tech, day, window) tuple, which needs a known tech. A
// row that can't be shown to share a stop never collapses into another (null).
const stopKey = (r) => {
  const day = calendarDay(r.scheduled_date);
  if (!day) return null;
  if (r.visit_id) return `v:${r.visit_id}|${r.technician_id || 'unassigned'}|${day}`;
  return r.technician_id && r.window_start ? `t:${r.technician_id}|${day}|${r.window_start}` : null;
};
// The stops (stopKey) on these days where some row is underway or done, by status
// or tracker — used by the passed-window read.
// arrivedOnly (the delay read): only arrival or completion counts — a stop the tech
// is still driving to can be late, and its own en-route row must not hide its delay.
async function startedStopKeys(conn, customerId, rows, { arrivedOnly = false } = {}) {
  const dates = [...new Set(rows.map((r) => calendarDay(r.scheduled_date)).filter(Boolean))];
  if (!dates.length) return new Set();
  const statuses = arrivedOnly ? ['on_site', 'completed'] : ['en_route', 'on_site', 'completed'];
  const trackStates = arrivedOnly ? ['on_property', 'complete'] : ['en_route', 'on_property', 'complete'];
  const advanced = await conn('scheduled_services').where({ customer_id: customerId })
    .whereIn('scheduled_date', dates)
    // a service record is definitive completion, whatever the lagging status says
    .where((b) => b.whereIn('status', statuses).orWhereIn('track_state', trackStates)
      .orWhereExists(function recorded() { this.select(1).from('service_records as sr').whereRaw('sr.scheduled_service_id = scheduled_services.id'); }))
    .select('visit_id', 'technician_id', 'scheduled_date', 'window_start');
  return new Set((advanced || []).map(stopKey).filter(Boolean));
}
// The occurrence the customer was PROMISED for each candidate: the no-show detector's
// own promise evidence (loadPromiseEvents + latestPromises: the newest window a
// message actually delivered), so an uncommunicated internal move never changes it.
// No promise event: the row's schedule (what booking showed them). { date, startHms }.
// A promise event with start_at null (a newer notice superseded the window without
// recording its replacement) means the promised time is UNKNOWN: null, and the row
// is skipped — never substitute the schedule and apologise for a window we can't name.
// Each row's STOP promise, the detector's own resolution: a grouped reminder's
// evidence sits on whichever member won the claim, so siblings are loaded and
// stopPromise picks the window across the members. A row's members are its
// PHYSICAL stop — same visit_id, tech and day (stopKey): a member reassigned to
// another tech or day keeps its visit_id but is a separate stop, and its own notices
// never speak for this one — plus any sibling the customer no longer expects
// (cancelled, skipped, …): stopPromise takes only its GROUPED evidence, which spoke
// for every member when it was sent (the claim owner of a grouped reminder can be
// cancelled while a silently moved sibling still holds that window).
// Map id → promise (absent: none).
const ATTENDED_STATUSES = ['completed'];
const promiseStopKey = (r) => (r.visit_id && stopKey(r)) || `row:${r.id}`;
async function stopPromiseMap(conn, rows, now) {
  const pick = (r) => ({ id: r.id, visit_id: r.visit_id, status: r.status, technician_id: r.technician_id, scheduled_date: r.scheduled_date });
  const own = [...new Map(rows.map((r) => [String(r.id), pick(r)])).values()];
  if (!own.length) return new Map();
  const detector = require('./no-show-detector');
  const known = new Set(own.map((r) => String(r.id)));
  const visitIds = [...new Set(own.map((r) => r.visit_id).filter(Boolean).map(String))];
  const siblings = visitIds.length
    ? ((await conn('scheduled_services').whereIn('visit_id', visitIds)
      .select('id', 'visit_id', 'status', 'technician_id', 'scheduled_date')) || [])
      .filter((r) => !known.has(String(r.id)) && visitIds.includes(String(r.visit_id))).map(pick)
    : [];
  const awaited = (m) => detector.LIVE_STATUSES.includes(m.status) || ATTENDED_STATUSES.includes(m.status);
  const membersOf = (row) => [...own, ...siblings].filter((m) => String(m.id) === String(row.id)
    || (row.visit_id && String(m.visit_id) === String(row.visit_id)
      && (promiseStopKey(m) === promiseStopKey(row) || !awaited(m))));
  const all = [...own, ...siblings];
  const events = detector.byVisit((await detector.loadPromiseEvents(conn, all.map((r) => String(r.id)), { now })) || []);
  const out = new Map();
  for (const row of own) {
    const promise = detector.stopPromise(membersOf(row), events, now);
    if (promise) out.set(String(row.id), promise);
  }
  return out;
}
async function promisedOccurrences(conn, rows, now) {
  const latest = await stopPromiseMap(conn, rows, now);
  const out = new Map();
  for (const row of rows) {
    const promise = latest.get(String(row.id));
    const start = toDate(promise?.start_at);
    if (promise && !start) { out.set(String(row.id), null); continue; }
    out.set(String(row.id), start
      ? { date: etDateString(start), startHms: `${start.toLocaleTimeString('en-US', ET_HHMM)}:00` }
      : { date: calendarDay(row.scheduled_date), startHms: row.window_start || null });
  }
  return out;
}

// Every not-started visit whose PROMISED customer-facing window has ended: the
// earliest is rendered, all of them ride in `passedKeys` for the send-time
// signature (a second window passing while a card waits must change it).
// Candidates are the customer's live rows near today — not only today's schedule —
// since an uncommunicated move can take a row off today while its promise is today.
// `exclude`: the confirmed missed occurrence (MISSED VISIT owns it): it is left out
// of the passed set, so the fact rendered — and passedKeys — is whatever ELSE is overdue.
async function findPastWindow({ conn, now, deriveWindow, customerId, exclude = null }) {
  const today = etDateString(now);
  const yesterday = etDateString(addETDays(now, -1));
  const nowMin = nowEtMinutes(now);
  const COLUMNS = ['id', 'visit_id', 'technician_id', 'scheduled_date', 'status', 'track_state', 'window_start', 'window_end',
    'window_display', 'time_window', 'service_type'];
  // every live row of THIS customer from 60 days back on, with no upper bound: an
  // uncommunicated move (forward or back) keeps the row in scan, and its promise
  // (stopPromiseMap) decides the occurrence — the detector's promisedVisitIds recall,
  // scoped to one customer instead of a fleet-wide read per inbound text
  const scanned = await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where('scheduled_date', '>=', etDateString(addETDays(now, -60)))
    .whereIn('status', NOT_STARTED_STATUSES)
    .select(...COLUMNS);
  const rows = (scanned || [])
    // not started (tracker unset or 'scheduled'), plus the service-record,
    // street-level-hold and sibling checks below
    .filter((row) => NOT_STARTED_STATUSES.includes(row.status) && trackNotStarted(row.track_state));
  if (!rows.length) return null;
  const promised = await promisedOccurrences(conn, rows, now);
  // the promised occurrence is today (or yesterday's, running past midnight)
  const candidates = rows.filter((row) => {
    const occ = promised.get(String(row.id));
    return !!occ && (occ.date === today || occ.date === yesterday);
  });
  if (!candidates.length) return null;
  const ids = candidates.map((r) => r.id);
  const [recorded, held, startedStops] = await Promise.all([
    conn('service_records').whereIn('scheduled_service_id', ids).select('scheduled_service_id'),
    // an uncleared street-level address hold was never dispatched: no passed window
    conn('scheduled_services as ss').whereIn('ss.id', ids)
      .whereExists(function unclearedAddressHold() { require('./street-level-hold').heldVisitSubquery(this, 'ss'); })
      .select('ss.id'),
    startedStopKeys(conn, customerId, candidates),
  ]);
  const done = new Set([...(recorded || []).map((r) => String(r.scheduled_service_id)), ...(held || []).map((r) => String(r.id))]);
  const passed = [];
  for (const row of candidates) {
    const key = stopKey(row);
    if (done.has(String(row.id)) || (key && startedStops.has(key))) continue;
    const occ = promised.get(String(row.id));
    // minutes since the promised day's midnight; yesterday's occurrence is +1440 behind
    const endMin = customerWindowEndMinutes({ window_start: occ.startHms });
    const nowOnDay = occ.date === today ? nowMin : nowMin + 1440;
    if (endMin == null || endMin >= nowOnDay) continue;
    // yesterday's occurrence counts only when its window ran past midnight into today
    if (occ.date !== today && endMin < 1440) continue;
    // the same OCCURRENCE — row, day and start — never just the row: a row reused for
    // another day/window keeps its own current fact (Codex #5610 r10)
    if (exclude && exclude.visitId && String(row.id) === exclude.visitId && occ.date === exclude.date
      && hhmmToMinutes(occ.startHms) === hhmmToMinutes(exclude.windowStart)) continue;
    passed.push({ row, occ, minutesPast: nowOnDay - endMin });
  }
  if (!passed.length) return null;
  // a visit-id tie-break: the same state must sign the same at draft and at send
  passed.sort((x, y) => `${x.occ.date}T${x.occ.startHms}`.localeCompare(`${y.occ.date}T${y.occ.startHms}`)
    || String(x.row.id).localeCompare(String(y.row.id)));
  const { row, occ, minutesPast } = passed[0];
  return {
    visitId: String(row.id),
    windowStart: occ.startHms,
    scheduledDate: occ.date,
    type: row.service_type || null,
    windowDisplay: windowLabel({ ...row, window_start: occ.startHms }, deriveWindow),
    minutesPast,
    // unassigned: there is no tech to check with — the reply says the office is checking
    assigned: !!row.technician_id,
    passedKeys: passed.map((p) => `${p.row.id}@${p.occ.date}T${p.occ.startHms}`),
  };
}

// ── missed visit ────────────────────────────────────────────────────────────
// A visit the office CONFIRMED as missed and has not settled (owner 2026-10-03,
// missed-visit worklist rulings). The nightly check's reschedule_log customer_noshow
// row only means "still open at 6 PM" — 64% of those visits were later cancelled and
// 27% completed — so a row reaches a customer only when ALL of these hold:
//   - a person pressed "This was a miss" on the office card (miss_confirmed_at, and
//     not a dispatch "No-show": that is the CUSTOMER not being there, with its own
//     notice and fee — never something we apologize for);
//   - nothing has settled it since (resolved_at IS NULL: not rebooked, completed,
//     cancelled, "Done" or "Not a miss" — services/not-closed-out.js);
//   - the visit itself is not a no_show, and its own state does not already settle
//     the row: settle-on-evidence is best-effort, and the nightly repair may not have
//     run yet, so a visit that is completed, cancelled, skipped or moved off the
//     missed slot is never called "not rebooked" (not-closed-out settlementFromVisit);
//     a row whose visit is gone is skipped.
// There is no guessing about later bookings: the office's recorded decision is the
// only signal. What was missed and where come from the occurrence scope frozen at
// log time; a row with no frozen scope is skipped, never read from the current row.
const MISSED_LOOKBACK_DAYS = 7;
// The fixed last line of the gate-on VISIT STATUS & OPEN LOOPS section once the
// missed-visit read exists: tells the model what MISSED VISIT covers, and marks
// the section's contract — a sealed-eval item frozen before this read lacks it, so
// it never grades the '7_m' prompt.
const MISSED_VISIT_SCOPE_LINE = `(MISSED VISIT lists a visit from the last ${MISSED_LOOKBACK_DAYS} days that our office confirmed we missed and has not yet rebooked.)`;
// The logged original START ("09:00:00-10:30:00" → "09:00:00"); writers store the
// internal job block as the end, so only the start is the promised window.
function missedWindowStart(originalWindow) {
  const start = /^\s*(\d{1,2}:\d{2})/.exec(String(originalWindow || ''));
  if (!start) return null;
  return start[1].length === 4 ? `0${start[1]}:00` : `${start[1]}:00`;
}
// The newest confirmed, unsettled miss in the lookback.
async function loadMissedVisit({ conn, customerId, now, deriveWindow }) {
  const today = etDateString(now);
  // ET calendar days, not fixed 24h periods (a DST week would reach an 8th day back)
  const since = etDateString(addETDays(now, -MISSED_LOOKBACK_DAYS));
  const yesterday = etDateString(addETDays(now, -1));
  const misses = (await conn('reschedule_log as rl')
    .leftJoin('scheduled_services as ss', 'ss.id', 'rl.scheduled_service_id')
    .where('rl.customer_id', customerId).where('rl.reason_code', 'customer_noshow')
    .where('rl.original_date', '<=', today).where('rl.original_date', '>=', since)
    .whereNotNull('rl.occurrence_service_type')
    .whereNotNull('rl.miss_confirmed_at')
    .whereNull('rl.resolved_at')
    // a dispatch "No-show" is the customer's absence, whoever logged or confirmed it
    .whereRaw("COALESCE(rl.miss_confirmed_by, '') NOT LIKE 'dispatch%'")
    .whereRaw("COALESCE(ss.status, '') <> 'no_show'")
    .orderBy('rl.original_date', 'desc').orderBy('rl.created_at', 'desc').orderBy('rl.id', 'asc')
    // every confirmed, unsettled row of the week (one customer: a handful at most).
    // No small cap: the checks below drop stale rows, and a cap applied first could
    // hide a valid older miss behind them. 100 is a backstop only.
    .limit(100)
    .select('rl.id', 'rl.scheduled_service_id', 'rl.original_date', 'rl.original_window', 'rl.occurrence_service_type',
      'ss.status as ss_status', 'ss.track_state as ss_track_state', 'ss.scheduled_date as ss_scheduled_date', 'ss.window_start as ss_window_start', 'ss.window_end as ss_window_end')) || [];
  const { settlementFromVisit } = require('./not-closed-out');
  for (const miss of misses) {
    if (!miss.ss_status) continue; // the visit row is gone: nothing to stand on
    // Only a visit that still has not started: an unstarted status AND tracker (the
    // tracker can lead a lagging status — under way, complete, cancelled or skipped
    // there means the visit is not waiting to be rebooked).
    // 'rescheduled' counts as waiting too: the legacy customer reschedule request
    // sets it while the visit keeps its old slot, and nothing is rebooked yet.
    if (![...NOT_STARTED_STATUSES, 'rescheduled'].includes(miss.ss_status) || !trackNotStarted(miss.ss_track_state)) continue;
    // A row with no frozen start (a windowless visit) cannot be checked for a later
    // move or against its promised window: never listed.
    if (!missedWindowStart(miss.original_window)) continue;
    if (settlementFromVisit(
      { status: miss.ss_status, scheduled_date: miss.ss_scheduled_date, window_start: miss.ss_window_start, window_end: miss.ss_window_end },
      { original_date: miss.original_date, original_window: miss.original_window },
    )) continue;
    // The check logs once the INTERNAL job block ends; the customer's promised
    // arrival window can still be open (a 5 PM start runs to 7 PM). A same-day miss
    // stays hidden until that promised window has passed (Codex #5610 r9).
    // A window crossing midnight (23:00-01:00) ends past 1440 and is still open
    // early the NEXT ET day (Codex #5610 r11).
    const startHms = missedWindowStart(miss.original_window);
    const promisedEnd = customerWindowEndMinutes({ window_start: startHms });
    const missedDay = calendarDay(miss.original_date);
    if (promisedEnd != null && ((missedDay === today && nowEtMinutes(now) < promisedEnd)
      || (missedDay === yesterday && promisedEnd > 1440 && nowEtMinutes(now) < promisedEnd - 1440))) continue;
    return {
      logId: String(miss.id),
      // the logged occurrence's row: a WINDOW PASSED / DELAY line for the same row yields to this one
      visitId: miss.scheduled_service_id ? String(miss.scheduled_service_id) : null,
      type: miss.occurrence_service_type,
      date: missedDay,
      windowStart: startHms,
      // the window that was MISSED, as promised: the logged start through the
      // arrival-window formatter, never the row's current (possibly moved) window
      windowDisplay: startHms ? windowLabel({ window_start: startHms }, deriveWindow) : null,
    };
  }
  return null;
}

// ── schedule changes ────────────────────────────────────────────────────────
// What the schedule records prove about the customer's coming visits (texting AI
// gap 3, owner 2026-11-26 "BUILD 1-6"): the thread can say "I asked to skip it" or
// "you moved me" while UPCOMING SERVICES says something else, and the drafter could
// not tell which was true. Two facts only, each one a finished sentence the drafter
// renders (sms-shadow-drafter scheduleChangesSection):
//  - moves: the LAST move in reschedule_log of each visit UPCOMING SERVICES lists
//    (the same rows in the same order: `upcomingServices`, the context's own list),
//    so the two sections never name different visits. Every writer that moves a
//    visit logs there: the rebooker for staff, the customer pages, auto-dispatch and
//    scripted moves, the day re-plan and the bulk move. Stated only when the record
//    proves it is the visit's current slot: the move's new day (and new start, when it
//    logged one) must equal the row's schedule now. A row edited since by a writer
//    that logs nothing, or a series sibling that moved with its anchor and has no row
//    of its own, states nothing. The OLD slot is named by its day only (a logged hour
//    may never have been told to the customer); the new window is UPCOMING SERVICES'
//    own window for the visit, and a day-only visit names none. A same-day move is
//    stated only for a visit whose window UPCOMING SERVICES shows.
//  - stopped: a coming visit whose own row says skipped or cancelled. A skip or cancel
//    the customer only ASKED for is not here (the row is still live), so the draft
//    has nothing to say it was done. The rows one cancel stopped together (same
//    service, cancelled the same minute: a cancelled plan) are one fact.
// Never a reason, never a note, never a new time.
const SCHEDULE_STOPPED_LIMIT = 3;
const SCHEDULE_HORIZON_DAYS = 60;
const STOPPED_STATUSES = ['skipped', 'cancelled'];
// A logged window ("09:00:00-11:00:00", "09:00-11:00" or a bare "09:00") -> its start
// as "HH:MM:SS", or null. Writers store the internal job block as the end, so only
// the start is the customer-facing window (the missed-visit read's rule).
const loggedStart = (value) => missedWindowStart(value);
const startMinutes = (value) => hhmmToMinutes(value);
// A logged row that moved the visit's slot: another day, or another start that day.
// A technician-only reassignment logs the same slot and is not a move.
function logMovedSlot(row) {
  const from = calendarDay(row.original_date);
  const to = calendarDay(row.new_date);
  if (!from || !to) return false;
  return from !== to || startMinutes(loggedStart(row.original_window)) !== startMinutes(loggedStart(row.new_window));
}
// The visit's newest slot-changing log row, when it is the slot the row holds now
// ({ last, movedAt, toStart }); null when there is none or it is not proven.
// A cross-day row that logged no window (the package follow-up date edit logs only the
// days) proves the day, not the hour: it is a day-only fact (`dateOnly`), whatever
// start the row holds. A same-day move always needs its logged start.
// A rain-out "let the customer pick a day" hand-off (rain-out.js PICK_LOG_MARKER in
// notes) parks the visit on a provisional due date the customer may still change: it is
// no booked move, and while it is the newest move nothing is stated. The booking that
// ends the pick (the customer's pick or Auto-Dispatch) logs its own row.
const CUSTOMER_PICK_LOG_MARKER = 'customer_pick';
// The day a move left. A booking that ends a customer-pick hand-off left the provisional
// due date, which was never booked: its "from" is the slot the hand-off took the visit
// off (the hand-off row's own original date).
function handOffBefore(last, logs) {
  const sameVisit = logs.filter((l) => String(l.scheduled_service_id) === String(last.scheduled_service_id));
  const before = sameVisit[sameVisit.indexOf(last) + 1];
  return before && before.notes === CUSTOMER_PICK_LOG_MARKER
    && calendarDay(before.new_date) === calendarDay(last.original_date) ? before : null;
}
function bookedFrom(last, logs) {
  const handOff = handOffBefore(last, logs);
  return handOff ? handOff.original_date : last.original_date;
}
// A row is a move only when the slot it left is one the customer could have been told.
// A placement is not: (i) a same-day row that left no hour (a no-hour due date got its
// first hour), and (ii) Auto-Dispatch's first placement (reason and actor
// 'auto_dispatch', auto-dispatch/apply.js, from a row with no window: its unplaced
// due-date shape). Auto-Dispatch sends no text of its own, so no message proves the
// customer knew that due date. The exception is a booking that ends a customer-pick
// hand-off: the hand-off left a booked slot, and that slot is its "from" (bookedFrom).
const AUTO_DISPATCH_ACTOR = 'auto_dispatch';
function isPlacement(last, logs) {
  if (handOffBefore(last, logs)) return false;
  if (loggedStart(last.original_window) != null) return false;
  const sameDay = calendarDay(last.original_date) === calendarDay(last.new_date);
  const autoDispatch = last.reason_code === AUTO_DISPATCH_ACTOR && last.initiated_by === AUTO_DISPATCH_ACTOR;
  return sameDay || autoDispatch;
}
function provenLastMove(visit, logs) {
  const last = logs.find((l) => String(l.scheduled_service_id) === String(visit.id) && logMovedSlot(l));
  if (!last || last.notes === CUSTOMER_PICK_LOG_MARKER || calendarDay(last.new_date) !== calendarDay(visit.scheduled_date)) return null;
  // the newest change was a placement: nothing is stated (never an older move behind it)
  if (isPlacement(last, logs)) return null;
  // the move is told as this service's: the service the row held when it moved (frozen in
  // the log) must be the one it holds now. A row with none frozen cannot tell: no fact.
  if (!last.occurrence_service_type || last.occurrence_service_type !== visit.service_type) return null;
  const movedAt = toDate(last.created_at);
  if (!movedAt) return null;
  const toStart = loggedStart(last.new_window);
  const crossDay = calendarDay(last.original_date) !== calendarDay(last.new_date);
  if (toStart == null && last.new_window == null && crossDay) return { last, movedAt, toStart: null, dateOnly: true };
  const sameStart = toStart == null ? visit.window_start == null : startMinutes(toStart) === startMinutes(visit.window_start);
  return sameStart ? { last, movedAt, toStart, dateOnly: false } : null;
}
// UPCOMING SERVICES' window for a listed visit, as it shows it: null for a day-only
// visit or one with no window (the send-time rebuild lists ids only, so null there:
// the window is not part of the signature, UPCOMING SERVICES owns it).
const listedId = (entry) => {
  const id = entry && (entry.scheduledServiceId ?? entry.id);
  return id == null ? null : String(id);
};
// Does the freshly read row still hold the slot the listed entry showed? The context form
// (UPCOMING SERVICES' own row) carries its date and window label: the label is re-derived
// from the fresh row the same way (day only for a day-only visit). The persisted form (the
// send-time rebuild) carries the raw date and start the draft verified. A visit moved
// between the two reads would glue the listed window onto the new day: it states no move.
const normWindow = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
// The slot a listed entry stands for, as { id, date, start, window, dayOnly }: what the
// customer sees (day, window text, day-only state) plus the raw start. Built from the
// FRESH row: the window is the one deriveWindow gives it (none when day-only). null
// when the row no longer holds what the entry showed (a visit moved, re-windowed or
// flipped day-only between the two reads), so no move is stated for it.
//  - the context form (UPCOMING SERVICES' own row: date, window label, windowDayOnly):
//    its day-only state is the context's own verdict;
//  - the persisted form (the send-time rebuild: date, start, window, dayOnly): the
//    day-only state is read again (dayOnlyNow), and every field must match.
function listedSlot(entry, visit, deriveWindow, dayOnlyNow) {
  const persisted = 'start' in entry;
  const dayOnly = persisted ? dayOnlyNow(visit) : entry.windowDayOnly === true;
  if (typeof deriveWindow !== 'function' && !dayOnly) return null;
  const slot = {
    id: String(visit.id),
    date: calendarDay(visit.scheduled_date),
    start: visit.window_start ?? null,
    window: dayOnly ? null : normWindow(deriveWindow(visit)),
    dayOnly,
  };
  if (slot.date !== calendarDay(entry.date)) return null;
  if (persisted) {
    const same = startMinutes(entry.start) === startMinutes(slot.start) && normWindow(entry.window) === slot.window && (entry.dayOnly === true) === dayOnly;
    return same ? slot : null;
  }
  return dayOnly || normWindow(entry.window) === slot.window ? slot : null;
}
// The day-only verdict for the send-time rebuild (persisted entries only): the AI-context
// rule (time-promise loadTimeDisplay), but a failed read throws, so an outage refuses
// retryably instead of reading as a change.
async function dayOnlyNowFor(conn, rows, now, needed) {
  if (!needed || !rows.length) return () => false;
  const display = await require('./time-promise').loadTimeDisplay(conn, rows, now);
  return (row) => {
    const verdict = display.get(row.id);
    if (!verdict || verdict.failed === true) throw new Error(`day-only read failed for visit ${row.id}`);
    return verdict.showHour === false;
  };
}
async function loadListedMoves(conn, customerId, upcomingServices, deriveWindow, now, strict) {
  const entries = (Array.isArray(upcomingServices) ? upcomingServices : []).filter((e) => listedId(e));
  if (!entries.length) return { moves: [], listed: [] };
  const ids = [...new Set(entries.map(listedId))];
  const [rows, logs] = await Promise.all([
    conn('scheduled_services').where({ customer_id: customerId }).whereIn('id', ids)
      .select('id', 'service_type', 'scheduled_date', 'status', 'track_state', 'window_start', 'window_display', 'time_window'),
    conn('reschedule_log')
      // the move must be this customer's: a visit handed to another customer keeps its
      // id, and its earlier owner's moves are never told to the new one
      .where({ customer_id: customerId })
      .whereIn('scheduled_service_id', ids)
      // non-moves are dropped by their slot, never their reason: a nightly "not closed
      // out" flag logs no new day, while a rain-out move can carry customer_noshow
      .whereNotNull('new_date')
      .orderBy('created_at', 'desc').orderBy('id', 'desc')
      .limit(500)
      .select('id', 'scheduled_service_id', 'original_date', 'new_date', 'original_window', 'new_window', 'reason_code', 'initiated_by', 'notes', 'occurrence_service_type', 'created_at'),
  ]);
  // UPCOMING SERVICES' own row rule: an en-route or on-site visit today whose status
  // still reads `rescheduled` is listed there, so it is live here too.
  const { isUpcomingListedRow } = require('./visit-context/statuses');
  const today = etDateString(now);
  // and its date floor (today onward, ET): a reply held past midnight never names
  // yesterday's visit, en route or not, as still listed
  const { calendarDay: rowDay } = require('./live-eta-destination');
  const isListedRow = (v) => Boolean(v) && (rowDay(v.scheduled_date) || '') >= today && isUpcomingListedRow(v, today);
  const byId = new Map((rows || []).map((r) => [String(r.id), r]));
  const liveRows = entries.map((e) => byId.get(listedId(e))).filter(isListedRow);
  const dayOnlyNow = await dayOnlyNowFor(conn, liveRows, now, entries.some((e) => 'start' in e));
  const moves = [];
  const listed = [];
  for (const entry of entries) {
    const visit = byId.get(listedId(entry));
    // a listed visit that is gone or no longer live (cancelled since) states no move
    const slot = isListedRow(visit) ? listedSlot(entry, visit, deriveWindow, dayOnlyNow) : null;
    if (!slot) {
      // Drafting: the prompt still shows this visit as UPCOMING SERVICES read it, but the row
      // no longer holds that slot (it changed between the two reads). It is marked
      // `unverified`, which no send-time rebuild ever produces, so the reply is refused.
      // The rebuild itself just drops it, which changes the signature the same way.
      if (!strict) listed.push({ id: listedId(entry), unverified: true });
      continue;
    }
    listed.push(slot);
    const proof = provenLastMove(visit, logs || []);
    if (!proof) continue;
    const fromDate = calendarDay(bookedFrom(proof.last, logs || []));
    const toDay = calendarDay(proof.last.new_date);
    moves.push({
      logId: String(proof.last.id),
      visitId: String(visit.id),
      type: visit.service_type || null,
      movedOn: etDateString(proof.movedAt),
      fromDate,
      toDate: toDay,
      toStart: proof.toStart,
      sameDay: fromDate === toDay,
      // a date-only log proves the day, not the hour: the sentence names no window
      toWindow: proof.dateOnly ? null : slot.window,
    });
  }
  return { moves, listed };
}
// The rows one cancel stopped together are one fact: same status and service, and for
// a cancel the same cancelled_at minute (a cancelled plan). A skip, or a cancel with no
// stamp, stands alone. Groups in date order (the rows come date-ordered).
function stoppedGroups(rows) {
  const groups = new Map();
  for (const r of rows) {
    const at = r.status === 'cancelled' ? toDate(r.cancelled_at) : null;
    const key = at ? `cancelled|${r.service_type || ''}|${Math.floor(at.getTime() / 60000)}` : `row|${r.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups.values()].map((members) => ({
    visitIds: members.map((m) => String(m.id)),
    type: members[0].service_type || null,
    status: members[0].status,
    date: calendarDay(members[0].scheduled_date),
    lastDate: calendarDay(members[members.length - 1].scheduled_date),
    count: members.length,
  }));
}
async function loadStopped(conn, customerId, now) {
  const { UPCOMING_SERVICE_STATUSES, LIVE_TRACK_STATES, isUpcomingListedRow } = require('./visit-context/statuses');
  const today = etDateString(now);
  const rows = (await conn('scheduled_services')
    .where({ customer_id: customerId })
    .where('scheduled_date', '>=', today).where('scheduled_date', '<=', etDateString(addETDays(now, SCHEDULE_HORIZON_DAYS)))
    // plus today's tracker-live rows (any status): UPCOMING SERVICES lists them
    // completed rows: a replacement done today still replaced the cancel
    .where((q) => q.whereIn('status', [...UPCOMING_SERVICE_STATUSES, ...STOPPED_STATUSES, 'completed'])
      .orWhere((live) => live.where('scheduled_date', today).whereIn('track_state', LIVE_TRACK_STATES)))
    .orderBy('scheduled_date').orderBy('window_start').orderBy('id')
    // one customer's next two months: a backstop, far above a real account
    .limit(200)
    .select('id', 'service_type', 'scheduled_date', 'status', 'track_state', 'property_id', 'cancelled_at')) || [];
  // A skipped or cancelled row the schedule replaced (a live row of the same service on
  // the same day) is not news: the live visit is in UPCOMING SERVICES.
  // the same property too (no property on both = the same): a visit at the customer's
  // other property never hides a cancel or skip here
  const dayKey = (r) => `${calendarDay(r.scheduled_date)}|${r.service_type || ''}|${r.property_id ?? ''}`;
  // UPCOMING SERVICES' own row rule: a replacement en route today that still reads
  // rescheduled replaces the cancel too
  // rescheduled replaces the cancel too, and so does a replacement already completed
  const going = rows.filter((r) => r.status === 'completed' || isUpcomingListedRow(r, today));
  const replaced = new Set(going.map(dayKey));
  // A stop beside a going visit of the same service that day at the OTHER property: the
  // sentence names service and day only, so it would read as that visit's cancel. It is
  // kept (`ambiguous`, so the signature still sees it) and renders no sentence.
  const anyProperty = (r) => `${calendarDay(r.scheduled_date)}|${r.service_type || ''}`;
  const besideGoing = new Set(going.map(anyProperty));
  const stops = rows.filter((r) => STOPPED_STATUSES.includes(r.status) && !replaced.has(dayKey(r)));
  return stoppedGroups(stops).map((g) => {
    const members = stops.filter((r) => g.visitIds.includes(String(r.id)));
    return members.some((r) => besideGoing.has(anyProperty(r))) ? { ...g, ambiguous: true } : g;
  }).slice(0, SCHEDULE_STOPPED_LIMIT);
}
// `listed`: the listed visits whose slot held, as { id, date, start } in UPCOMING SERVICES'
// order. The draft persists it, so the send-time rebuild asks about the same visits and
// checks each still holds the slot the draft verified.
async function loadScheduleChanges({ conn, customerId, now, deriveWindow = null, upcomingServices = [], strict = false }) {
  const [{ moves, listed }, stopped] = await Promise.all([
    loadListedMoves(conn, customerId, upcomingServices, deriveWindow, now, strict),
    loadStopped(conn, customerId, now),
  ]);
  return { moves, stopped, listed };
}
// The schedule facts as one comparable string ('' when there are none, 'unread' when
// the read failed): the send boundary rebuilds them and refuses when this changed, so
// a later move, skip or cancel, or any change to a listed visit's slot, retires a reply
// written before it.
function scheduleChangesSignature(scheduleChanges) {
  if (!scheduleChanges || typeof scheduleChanges !== 'object') return 'unread';
  const key = (...parts) => parts.map((x) => (x == null ? '' : String(x))).join(':');
  // every listed slot (day, start, window text, day-only state): any slot change refuses,
  // a first move included (the moved visit drops out of the rebuilt list)
  const listed = (scheduleChanges.listed || []).map((l) => (l.unverified ? `listed:${key(l.id)}:unverified` : `listed:${key(l.id, l.date, l.start, l.window, l.dayOnly === true)}`));
  const moves = (scheduleChanges.moves || []).map((m) => `moved:${key(m.logId, m.visitId, m.type, m.movedOn, m.fromDate, `${m.toDate}T${m.toStart ?? ''}`, m.toWindow)}`);
  const stopped = (scheduleChanges.stopped || []).map((g) => `stopped:${key(g.status, g.type, [].concat(g.visitIds || []).join(','), g.date, g.lastDate, g.ambiguous === true)}`);
  return [...listed, ...moves, ...stopped].join('|');
}

// ── open promises / asks ────────────────────────────────────────────────────
// A short fingerprint of the commitment fields a draft can restate (kind, wording):
// a staff edit that keeps the row open changes it.
function commitmentRevision(r) {
  const basis = [r && r.kind, r && r.description].map((v) => (v == null ? '' : String(v))).join('|');
  return require('crypto').createHash('sha1').update(basis).digest('hex').slice(0, 12);
}
// Redact before clipping: a credential straddling the cap would lose the words
// the redactor keys on (lazy require — the aggregator requires this module).
const safeDescription = (value) => clip(require('./context-aggregator').redactAccessCodes(String(value == null ? '' : value)), DESCRIPTION_MAX);
// The canonical commitment timing (call-commitments implicitDueAt): a human entry
// added later to an older call dates from its own row, not the call.
const rowSourceAt = (r) => (r.source === 'human' ? toDate(r.created_at) : null)
  || toDate(r.call_started_at) || toDate(r.sms_started_at) || toDate(r.created_at);

// Every open Waves-owned call promise for the customer. The canonical reader pages in
// its own order (overdue / due first, oldest call first), but the facts render the
// newest five — so it is read to the end (bounded) rather than one capped page, and
// a fresh promise behind many older ones is never dropped. Shared with the send check.
const CALL_PAGE = 200;
const CALL_PAGES_MAX = 10;
async function allOpenCallCommitments(conn, { customerId, now = new Date() }) {
  const { listOpenCommitments } = require('./call-commitments');
  const rows = [];
  for (let p = 0; p < CALL_PAGES_MAX; p += 1) {
    const page = (await listOpenCommitments(conn, { customerId, party: 'waves', limit: CALL_PAGE, offset: p * CALL_PAGE, now })) || [];
    rows.push(...page);
    if (page.length < CALL_PAGE) break;
  }
  return rows;
}

// Every open SMS/email commitment in one lane ('promise' | 'request'), paged to the
// end: the reader orders by due / oldest source, the facts render the newest five.
async function allSmsLane(conn, { customerId, now = new Date(), channels = null, lane }) {
  const { listSmsCommitments } = require('./sms-operational-actions');
  const rows = [];
  for (let p = 0; p < CALL_PAGES_MAX; p += 1) {
    const page = (await listSmsCommitments(conn, { customerId, limit: SMS_PAGE, offset: p * SMS_PAGE, now, channels, lane })) || [];
    rows.push(...page);
    if (page.length < SMS_PAGE) break;
  }
  return rows;
}
const SMS_PAGE = 200;

// asOf (late drafts): a row's source time is not enough. A promise extracted from a call that spans the
// text, or a row a person created or edited after it, carries what was said after the text. Keep only rows
// whose own created_at and updated_at are at or before asOf; a row whose write times cannot be read (a
// failed read, a row gone) is left out. One extra read, late drafts only; live drafts never reach it.
async function writtenBy(conn, rows, asOf, read) {
  if (!rows.length) return rows;
  const written = await read('commitment write times', null, () => conn('call_commitments')
    .whereIn('id', rows.map((r) => r.id))
    .select('id', 'created_at', 'updated_at'));
  const byId = new Map((Array.isArray(written) ? written : []).map((w) => [String(w.id), w]));
  const limit = asOf.getTime();
  return rows.filter((r) => {
    const w = byId.get(String(r.id));
    if (!w) return false;
    const last = Math.max(toDate(w.created_at)?.getTime() || 0, toDate(w.updated_at)?.getTime() || 0);
    return last > 0 && last <= limit;
  });
}

async function loadCommitments({ conn, customerId, now, strict, asOf = null }) {
  // strict (a send-time rebuild): every nested read throws instead of reading as empty
  const read = strict ? (_field, _fallback, fn) => fn() : safely;
  const rows = [];
  // Call promises: read regardless of GATE_CALL_COMMITMENTS — it gates
  // writing; rows recorded while it was on are still owed after a rollback.
  {
    const calls = await read('call commitments', [], () => allOpenCallCommitments(conn, { customerId, now }));
    for (const r of calls) rows.push({ ...r, __source: 'call' });
  }
  // SMS + email rows share one reader; each channel keeps its own gate.
  await read('sms/email commitments', null, async () => {
    const { smsCommitmentsEnabled } = require('./sms-operational-actions');
    const smsOn = smsCommitmentsEnabled();
    const emailOn = gateEnvValue('GATE_EMAIL_OPERATIONAL_ACTIONS');
    if (!smsOn && !emailOn) return null;
    // only the enabled channels, each lane read to the end of its pages, and each
    // row classified by the lane query that returned it (never a second read whose
    // failure could turn a customer's request into a promise of ours)
    const channels = [smsOn && 'sms', emailOn && 'email'].filter(Boolean);
    for (const lane of ['promise', 'request']) {
      const listed = await allSmsLane(conn, { customerId, now, channels, lane });
      for (const r of listed.filter((x) => (x.channel === 'email' ? emailOn : smsOn))) {
        rows.push({ ...r, __lane: lane, __source: r.channel === 'email' ? 'email' : 'sms' });
      }
    }
    return null;
  });

  const seen = new Set();
  const deduped = rows.filter((r) => {
    const key = String(r.id);
    if (seen.has(key)) return false;
    seen.add(key);
    // asOf (late drafts): a promise or ask that began after that instant, such as the reply
    // staff sent to the very text being drafted, is not a fact the live draft could have read.
    // A row with no usable start time stays (it cannot be proven late).
    if (asOf) {
      const at = rowSourceAt(r);
      if (at && at.getTime() > asOf.getTime()) return false;
    }
    return true;
  });
  const unique = asOf ? await writtenBy(conn, deduped, asOf, read) : deduped;
  const byRecent = (a, b) => (rowSourceAt(b)?.getTime() || 0) - (rowSourceAt(a)?.getTime() || 0);

  // customerWaiting: a text/email the customer sent that asks us for something
  // (basis 'request'). A customer-party CALL row is something the customer
  // promised us, so it appears in neither list.
  const isWaiting = (r) => r.__source !== 'call' && r.__lane === 'request';
  const isWeOwe = (r) => (r.__source === 'call' ? r.party === 'waves' : r.__lane === 'promise');

  // No deadline is restated: due_at can be an internal default (a 48h reminder for
  // an untimed "I'll call you back"), an earliest-action floor ("after 3 PM") or
  // pass between draft and send, and effective_due_at can be a staff snooze. Each
  // line carries the day it was asked instead, which also anchors any relative
  // timing the description itself holds ("later today").
  const weOwe = unique.filter(isWeOwe).sort(byRecent).slice(0, LIST_MAX).map((r) => {
    const at = rowSourceAt(r);
    return {
      // call_commitments.id + a revision of what is rendered — the send boundary
      // re-checks it is still open and unedited.
      id: r.id == null ? null : String(r.id),
      rev: commitmentRevision(r),
      kind: r.kind || null,
      description: safeDescription(r.description),
      since: at ? etDateString(at) : null,
      source: r.__source,
    };
  });
  const customerWaiting = unique.filter(isWaiting).sort(byRecent).slice(0, LIST_MAX).map((r) => {
    const at = rowSourceAt(r);
    return { id: r.id == null ? null : String(r.id), rev: commitmentRevision(r), kind: r.kind || null, description: safeDescription(r.description), since: at ? etDateString(at) : null, source: r.__source };
  });
  return { weOwe, customerWaiting };
}

/**
 * @param {object} args
 * @param {string} args.customerId
 * @param {Array}  args.upcomingServices  context.upcomingServices (mapped rows: isToday, tech, scheduledServiceId)
 * @param {Date}   [args.now]
 * @param {Function} [args.deriveWindow]  row -> customer-facing window label (the aggregator's own deriveWindow)
 * @param {Function} [args.conn]          knex handle (tests)
 * @param {Date}   [args.asOf]          late drafts: leave out open promises and asks that began after this instant
 */
// strict (the send-time rebuild): a failed read throws instead of becoming an
// empty field, so an outage is a retryable recheck failure, never "the facts changed".
// Commitments are skipped there (they have their own recheck) unless
// withCommitments (the gratitude boundary needs the whole picture).
// withScheduleChanges: read SCHEDULE CHANGES (default: every drafting read; a strict
// rebuild reads it only when the draft it checks showed it). A late draft (asOf) reads
// it as it is now, like the window and delay facts: the reply goes out now.
// upcomingServices: the visits UPCOMING SERVICES lists (the context's own rows; at send,
// the ids the draft persisted), so SCHEDULE CHANGES names the same visits.
async function loadVisitLoops({ customerId, now = new Date(), deriveWindow = null, conn = db, strict = false, withCommitments = false, asOf = null, withScheduleChanges = !strict, upcomingServices = [] } = {}) {
  const out = emptyVisitLoops();
  if (!customerId) return out;
  const ctx = { conn, now, deriveWindow, customerId, strict, asOf };
  const read = strict ? (_field, _fallback, fn) => fn() : safely;

  // The confirmed miss first: the same occurrence is left out of the passed-window
  // read, so that fact names whatever else is overdue (one instruction per visit).
  const missedVisit = await read('missed visit', null, () => loadMissedVisit(ctx));
  const pastWindow = await read('past window', null, () => findPastWindow({ ...ctx, exclude: missedVisit }));

  const [lateAlert, commitments, scheduleChanges] = await Promise.all([
    read('late alert', null, () => loadLateAlert({ ...ctx, exclude: missedVisit })),
    strict && !withCommitments
      ? { weOwe: [], customerWaiting: [] }
      : read('commitments', { weOwe: [], customerWaiting: [] }, () => loadCommitments(ctx)),
    withScheduleChanges ? read('schedule changes', null, () => loadScheduleChanges({ ...ctx, upcomingServices })) : null,
  ]);

  // A confirmed miss leaves the row unstarted, so the same occurrence could also read
  // as a delay or a passed window: both reads leave that occurrence out (`exclude`),
  // so the miss is listed once and anything ELSE late or overdue still shows.
  out.lateAlert = lateAlert;
  out.pastWindow = pastWindow;
  out.missedVisit = missedVisit;
  out.weOwe = commitments.weOwe;
  out.customerWaiting = commitments.customerWaiting;
  out.scheduleChanges = scheduleChanges;
  return out;
}

// The time-sensitive VISIT STATUS facts a reply can restate, as one comparable
// string (null when none): a delay or tracking gap (its visit occurrence, service
// and kind) and a passed window (its occurrence and service). The send boundary
// rebuilds the facts for the customer and
// refuses when this changed — a reschedule, a completion or a resolved alert all
// show up here, with no recheck per fact. Raw window_start, never the display
// label (the rebuild has no deriveWindow).
function visitStatusSignature(visitLoops) {
  const v = visitLoops && typeof visitLoops === 'object' ? visitLoops : {};
  const key = (...parts) => parts.map((x) => (x == null ? '' : String(x))).join(':');
  // the occurrence: visit + date + window start (a same-hour move to another day changes it)
  const at = (f) => `${f.visitId}@${f.scheduledDate ?? ''}T${f.windowStart ?? ''}`;
  const parts = [
    v.lateAlert && `late:${key(at(v.lateAlert), v.lateAlert.visitType, v.lateAlert.type, v.lateAlert.missingTracking === true)}`,
    // the confirmed occurrence: a newer miss, or this one settled, changes it
    v.missedVisit && `missed:${key(v.missedVisit.logId, v.missedVisit.type, `${v.missedVisit.date ?? ''}@${v.missedVisit.windowStart ?? ''}`)}`,
    v.pastWindow && `past:${key(at(v.pastWindow), v.pastWindow.type)}:${[].concat(v.pastWindow.passedKeys || []).join(',')}:${v.pastWindow.assigned === false ? 'unassigned' : 'assigned'}`,
  ].filter(Boolean);
  return parts.length ? parts.join('|') : null;
}

module.exports = { loadVisitLoops, loadCommitments, emptyVisitLoops, MISSED_VISIT_SCOPE_LINE, commitmentRevision, visitStatusSignature, scheduleChangesSignature, loadScheduleChanges, allOpenCallCommitments, allSmsLane };
