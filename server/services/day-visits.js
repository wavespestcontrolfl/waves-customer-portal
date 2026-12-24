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

/** The customer's live visits on one ET day, any technician, in order. Throws on a failed read. */
async function loadDayVisits(conn, customerId, day) {
  const query = conn('scheduled_services as s')
    .leftJoin('customer_properties as p', function ownProperty() {
      this.on('p.id', '=', 's.property_id').andOn('p.customer_id', '=', 's.customer_id');
    })
    .where({ 's.customer_id': customerId, 's.scheduled_date': day })
    .where((q) => q.whereNull('s.status').orWhereNotIn('s.status', RETAINED_HISTORY_STATUSES))
    .where((q) => q.whereNull('s.reservation_expires_at').orWhereRaw('s.reservation_expires_at > NOW()'))
    .whereRaw(require('./stops-ahead').placedOrLegacySql('s'));
  require('./visit-hold').excludeHeld(query, 's');
  return query.orderByRaw('s.window_start ASC NULLS LAST, s.id').select('s.id', 's.customer_id', 's.status', 's.track_state', 's.arrived_at',
    's.payer_id', 's.service_type', 's.scheduled_date', 's.window_start', 's.source_action', 's.customer_confirmed',
    's.service_address_line1', 's.service_address_line2', 's.service_address_city', 's.service_address_state',
    's.service_address_zip', 'p.address_line1', 'p.address_line2');
}

const holderAlone = (customer, visits) => require('./app-link-cards')
  .linkReachesOnlyAccountHolder(customer, [customer?.payer_id, ...visits.map((v) => v.payer_id)]);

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
  if (!holderAlone(customer, visits)) return null;
  // A booking the office has not reviewed yet is not told to the customer here either.
  const listed = visits.filter((v) => !require('./call-booking-source-actions').isUnreviewedDispatchOwned(v));
  if (!listed.some((v) => String(v.id) !== String(svc.id))) return null;
  return { customer, visits: listed };
}

module.exports = { live, loadDayVisits, holderAlone, listedDay };
