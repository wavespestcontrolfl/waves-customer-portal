'use strict';

/**
 * A customer's visits on one ET day, for the page a day reminder links to (GATE_DAY_REMINDER_FIRST_STOP, owner 2026-12-24
 * "yes, build it"): routes/appointment-public.js `dayVisits`. Never across customer_id. The page opens with no sign-in, so
 * the list needs the signed key of that day's own link (appointment-link.js) and an account whose links reach the holder
 * alone, both read on every load.
 */
const { etDateString } = require('../utils/datetime-et');
const { RETAINED_HISTORY_STATUSES } = require('./visit-context/statuses');

const live = () => require('../config/feature-gates').dayReminderFirstStopLive?.() === true;

/**
 * The customer's live visits on one ET day, any technician, in driving order (first-stop-run.js). Route positions of two
 * technicians do not compare, so on a shared day the arrival window alone decides. A row with a customer is a real booking
 * whatever its hold expiry says (slot-reservation.js uncommittedHoldQuery). Throws on a failed read.
 */
async function loadDayVisits(conn, customerId, day) {
  const query = conn('scheduled_services as s')
    .leftJoin('customer_properties as p', function ownProperty() {
      this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id');
    })
    .where({ 's.customer_id': customerId, 's.scheduled_date': day })
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES))
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  const rows = await query.select('s.id', 's.customer_id', 's.property_id', 's.visit_id', 's.status', 's.track_state', 's.arrived_at',
    's.payer_id', 's.service_type', 's.scheduled_date', 's.window_start', 's.window_end', 's.source_action', 's.customer_confirmed',
    's.service_address_line1', 's.service_address_line2', 's.service_address_city', 's.service_address_state',
    's.service_address_zip', 's.technician_id', 's.route_order', conn.raw("to_char(s.window_start, 'HH24:MI') as start"),
    'p.address_line1', 'p.address_line2');
  const oneRoute = new Set(rows.map((r) => r.technician_id)).size === 1;
  return require('./first-stop-run').drivingOrder(oneRoute ? rows : rows.map((r) => ({ ...r, route_order: null }))).day;
}

// A link that lists the day may go out, or list it: the account's links reach the holder alone, and no visit is part of a
// grouped stop (one stop, one window, its own notices: visit-groups). `visits` may hold more rows than the list shows.
const dayMayBeListed = (customer, visits) => !visits.some((v) => v.visit_id) && require('./app-link-cards')
  .linkReachesOnlyAccountHolder(customer, [customer?.payer_id, ...visits.map((v) => v.payer_id)]);

// A booking the office has not reviewed yet: the page does not list it, so no other visit's text may stand for it.
const toldToCustomer = (v) => !require('./call-booking-source-actions').isUnreviewedDispatchOwned(v);

/**
 * The day's visits for the appointment page of `svc`, or null. Only for the link of that day's own text (`key`,
 * appointment-link.js: a link of the same visit that someone else was given earlier has none), only until the day is over,
 * and only while the account's links reach the holder alone. Throws on a failed read.
 */
async function listedDay(conn, svc, day, key, now = new Date()) {
  if (!live() || !day || day < etDateString(now)) return null;
  if (!require('./appointment-link').dayListKeyValid(svc, day, key)) return null;
  const customer = await conn('customers').where({ id: svc.customer_id }).first();
  const visits = await loadDayVisits(conn, svc.customer_id, day);
  // This visit counts too when it is no longer one of the day's (cancelled, on hold): its payer has the same link.
  const own = await conn('scheduled_services').where({ id: svc.id }).first('payer_id', 'visit_id');
  if (!own || !dayMayBeListed(customer, [own, ...visits])) return null;
  const listed = visits.filter(toldToCustomer);
  if (!listed.some((v) => String(v.id) !== String(svc.id))) return null;
  return { customer, visits: listed };
}

module.exports = { live, loadDayVisits, dayMayBeListed, toldToCustomer, listedDay };
