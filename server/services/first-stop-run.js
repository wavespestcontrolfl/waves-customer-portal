/**
 * One on-the-way text and one arrived text for a RUN of one customer's homes
 * (GATE_FIRST_STOP_RUN_TEXT, owner 2026-12-24: "fire only once, for combined or neighbor visits, but it
 * should be the first in the schedule, regardless if it's the primary, rental, etc").
 *
 * A RUN is one customer_id's visits on one ET day, with the same technician, at two or more different saved
 * properties, with no other customer's visit between them and no more than an hour between the planned end of one
 * and the start of the next (owner 2026-12-24, "gaps should matter"). This module answers what the run is, whether a
 * quiet home may send its text, and which homes that text stands for. The text itself is the standard one; the
 * tracker page it links to lists the homes (routes/track-public.js runHomes). WHO is already told stays in
 * one-text-per-day.js (the recorded delivery): there is no second coverage system here.
 *
 *  - Order: arrival window, then route_order, then id. route_order is often missing on part of a day, so the
 *    window leads; when some stop has no window and every stop has a route_order, route_order decides. Another
 *    customer's stop with neither could be anywhere: no run that day, each home is judged alone.
 *  - LINKED jobs (linked-day-jobs.js, the Same-day jobs box; owner 2026-12-27 "if they're linked") are one run even with a
 *    gap or another customer's stop between them, and a job the office unlinked is in no run. A job that is never
 *    linked because it bills on its own (annual prepay) still runs back to back as above.
 *  - A finished stop still counts as a stop (the truck was there); another customer's cancelled, skipped, no-show,
 *    moved, held or expired-hold row does not. This customer's own such row is no home of the run, but a text
 *    sent from it before it dropped out still counts as told (`tellers`).
 *  - A home whose own settings row turns this text off is the customer's choice: it never
 *    sends and no text stands for it, but it does not end the run. Same for a visit with no saved property.
 *  - Never across customer_id, even next door (owner ruling, two accounts at one address line).
 *  - Only an account whose links reach the account holder alone has runs (linkReachesOnlyAccountHolder: no service
 *    contact on the account, no third-party payer on it or on a visit). The tracker link opens with no sign-in and
 *    also goes to those people, and they must not read the holder's other addresses: each home is judged alone.
 */
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');

const AHEAD_STATUSES = ['pending', 'confirmed', 'en_route'];

// Planned end of one stop to the start of the next. Longer than this and the customer is no longer waiting on one trip.
const MAX_GAP_MINUTES = 60;

const homeStamp = (propertyId, start) => `${propertyId}@${start || ''}`;

function compareStops(a, b, byRoute) {
  const start = (row) => row.start || '99:99';
  const order = (row) => (row.route_order == null ? Infinity : Number(row.route_order));
  const byOrder = order(a) === order(b) ? 0 : order(a) - order(b);
  return (byRoute ? byOrder : 0) || start(a).localeCompare(start(b)) || byOrder || String(a.id).localeCompare(String(b.id));
}

const minutes = (clock) => (clock ? Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5)) : null);

function drivingOrder(rows) {
  const byRoute = rows.some((r) => !r.start) && rows.every((r) => r.route_order != null);
  return { byRoute, day: [...rows].sort((a, b) => compareStops(a, b, byRoute)) };
}

// Does `row` carry on the block that starts with `first` and is planned to end at `end`?
const carriesOn = (first, end, row) => Boolean(first) && String(row.customer_id) === String(first.customer_id)
  && !(end != null && row.start && minutes(row.start) - end > MAX_GAP_MINUTES);

/** Pure: the block of one customer's stops around `visitId` in the technician's day, in driving order. */
function blockAround(rows, visitId) {
  const { byRoute, day } = drivingOrder(rows);
  const own = day.find((r) => String(r.id) === String(visitId));
  if (!own) return [];
  if (!byRoute && day.some((r) => !r.start && String(r.customer_id) !== String(own.customer_id))) return [own];
  let block = [];
  let end = null; // the planned end of the block's stops still on the day: a dropped stop fills no gap
  for (const row of day) {
    if (!carriesOn(block[0], end, row)) {
      if (block.includes(own)) break;
      block = [];
      end = null;
    }
    block.push(row);
    if (!RETAINED_HISTORY_STATUSES.includes(row.status)) end = Math.max(end, minutes(row.end || row.start)) || null;
  }
  return block;
}

/** Pure: the block around `visitId` once the day's links (`found`, linked-day-jobs.js loadDays; null = none) are applied. */
function blockWithLinks(rows, visitId, found) {
  const own = blockAround(rows, visitId);
  if (!found) return own;
  const leftOut = new Set(found.jobs.filter((j) => j.unlinked).map((j) => String(j.id)));
  if (leftOut.has(String(visitId))) return own.filter((r) => String(r.id) === String(visitId));
  // The jobs on one invoice. Homes linked by hand, hours apart, on no shared one keep a text each: one would come hours early.
  const linked = rows.filter((r) => found.linked.has(String(r.id)));
  const joined = own.some((r) => linked.includes(r)) ? [...own, ...linked.flatMap((r) => blockAround(rows, r.id))] : own;
  const ids = new Set(joined.map((r) => String(r.id)).filter((id) => !leftOut.has(id)));
  return drivingOrder(rows).day.filter((r) => ids.has(String(r.id)));
}

/** The customer's linked day ({ jobs, linked }), or null: gate off, or nothing to link. Throws on a failed read. */
async function linkedDay(conn, customerId, day) {
  const LinkedDayJobs = require('./linked-day-jobs');
  if (!LinkedDayJobs.linkedJobsLive()) return null;
  return (await LinkedDayJobs.loadDays(conn, [day], customerId))[0] || null;
}

function loadDay(conn, visitId) {
  const query = conn('scheduled_services as me')
    .join('scheduled_services as s', function sameTechnicianDay() {
      this.on('s.technician_id', '=', 'me.technician_id').andOn('s.scheduled_date', '=', 'me.scheduled_date');
    })
    .leftJoin('customer_properties as p', function ownProperty() {
      this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id');
    })
    .leftJoin('property_notification_prefs as pp', 'pp.property_id', 'p.id')
    .where('me.id', visitId)
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES).orWhereRaw('s.customer_id = me.customer_id'))
    .where((q) => q.whereNull('s.reservation_expires_at').orWhereRaw('s.reservation_expires_at > NOW()'))
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  return query.select('s.id', 's.customer_id', 's.status', 's.track_state', 's.route_order', 's.arrived_at', 's.payer_id',
    's.service_type', 's.scheduled_date', 's.window_start',
    conn.raw("to_char(s.window_start, 'HH24:MI') as start"),
    conn.raw("to_char(s.window_end, 'HH24:MI') as end"), conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"),
    'p.id as property_id', 'p.is_primary', 'p.active', 'p.relationship', 'p.address_line1', 'p.address_line2',
    'pp.tech_en_route', 'pp.tech_arrived');
}

// This home's own answer for the text, by the rules that hold without the run.
function homeAnswer(row, column, customerPrefs) {
  const prefs = require('./property-notification-prefs');
  const saved = prefs.propertyTextsEnforced()
    && prefs.qualifyingProperty({ is_primary: row.is_primary, active: row.active, relationship: row.relationship });
  if (!saved) return { on: customerPrefs?.[column] === true, refused: false };
  return { on: prefs.effectivePropertyToggles(saved, row, customerPrefs)[column], refused: row[column] === false };
}

async function holderAloneGetsLinks(conn, customerId, block) {
  const customer = await conn('customers').where({ id: customerId }).first();
  return require('./app-link-cards').linkReachesOnlyAccountHolder(customer, [customer?.payer_id, ...block.map((r) => r.payer_id)]);
}

/**
 * The run `visitId` belongs to, for one text kind: { day, customerId, tellers, stops, visits: [{ id, propertyId,
 * stamp, on, ahead }] } in driving order. `tellers`: every visit of the block whose sent text may have told the customer.
 * `stops`: the rows still on the day. `visits`: those a text may stand for; `ahead` = still to be reached. null = the visit
 * was never in a block of two homes. Throws on a failed read.
 */
async function loadRun(conn, visitId, kind) {
  const rows = await loadDay(conn, visitId);
  const own = rows.find((r) => String(r.id) === String(visitId));
  const homes = new Set(rows.filter((r) => r.property_id && String(r.customer_id) === String(own?.customer_id)).map((r) => String(r.property_id)));
  if (homes.size < 2) return null;
  const block = blockWithLinks(rows, visitId, await linkedDay(conn, own.customer_id, own.day)).filter((r) => r.property_id);
  if (new Set(block.map((r) => String(r.property_id))).size < 2) return null;
  const { customer_id: customerId, day } = block[0];
  if (!(await holderAloneGetsLinks(conn, customerId, block))) return null;
  const customerPrefs = await conn('notification_prefs').where({ customer_id: customerId }).first('tech_en_route', 'tech_arrived');
  const column = require('./property-notification-prefs').TRACK_TEXT_TOGGLE[kind];
  const stops = block.filter((row) => !RETAINED_HISTORY_STATUSES.includes(row.status));
  const visits = [];
  for (const row of stops) {
    const { on, refused } = homeAnswer(row, column, customerPrefs);
    if (refused) continue;
    const reached = Boolean(row.arrived_at) || ['on_site', 'completed'].includes(row.status);
    visits.push({
      id: String(row.id),
      propertyId: String(row.property_id),
      stamp: homeStamp(row.property_id, row.start),
      on,
      ahead: !reached && (!row.status || AHEAD_STATUSES.includes(row.status)),
    });
  }
  return { day, customerId: String(customerId), tellers: block.map((r) => String(r.id)), stops, visits };
}

/**
 * May a home that is quiet only by default send this text? Yes when some home of its run has the text on,
 * another home of the run is still ahead (the text speaks for it too), and no other visit of the run already
 * told the customer. Throws on a failed read: the caller keeps the home quiet.
 */
async function runSpeaksForQuietHome(conn, visitId, kind) {
  if (!require('../config/feature-gates').firstStopRunTextLive?.()) return false;
  const run = await loadRun(conn, visitId, kind);
  const own = run?.visits.find((v) => v.id === String(visitId));
  if (!own || !run.visits.some((v) => v.on) || !homesAhead(run, visitId)) return false;
  const others = run.tellers.filter((id) => id !== String(visitId));
  return !(await require('./one-text-per-day').toldByAnyOf(conn, { ...run, kind, visitIds: others }));
}

/**
 * Pure: the visits at the run's OTHER homes that `senderId`'s text stands for: still ahead, with no text of their
 * own (`toldIds`). { visit id: stamp }, or null when there are none.
 */
function homesAhead(run, senderId, toldIds = new Set()) {
  const own = run.visits.find((v) => v.id === String(senderId));
  if (!own) return null;
  const others = run.visits.filter((v) => v.ahead && v.propertyId !== own.propertyId && !toldIds.has(v.id));
  return others.length ? Object.fromEntries(others.map((v) => [v.id, v.stamp])) : null;
}

module.exports = { homeStamp, drivingOrder, blockAround, blockWithLinks, linkedDay, loadRun, runSpeaksForQuietHome, homesAhead };
