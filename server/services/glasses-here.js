'use strict';

/**
 * Which visit he is at, for an iPhone whose page sleeps in his pocket (owner "Yes." 2026-12-28, app 1.17). The app asks when
 * he presses, so a photo, a house note and "finish this visit" go to the next visit without the phone in his hand.
 *
 * On site is the only sign, as on the open page (client/src/hooks/useGlassesStopPhotos.js activeGlassesVisit). Two homes on
 * site at once is not decided here: the app stays with what the page said last. The home's place goes along, for the app
 * checks the distance itself: his position is not sent.
 */
const db = require('../models/db');
const { extractDestination } = require('./gps-arrival-detector');
const { etDateString } = require('../utils/datetime-et');

const homeOf = (row) => [row.customer_id, row.property_id, row.service_address_line1].join('|');

/** { at: 'visit', visit } | { at: 'none' } | { at: 'unsure' }. `known` = the visit the app has now: one of several services at
 * the same home stays the one it was. */
async function visitHere({ tech }, known = null) {
  const rows = await db('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
    .where({ 's.technician_id': tech.id, 's.status': 'on_site', 's.scheduled_date': etDateString() }).whereNull('c.deleted_at')
    .orderByRaw('s.window_start NULLS LAST, s.id')
    .select('s.id', 's.customer_id', 's.property_id', 's.lat as service_lat', 's.lng as service_lng',
      's.service_address_line1', 's.service_address_zip', 's.service_address_city', 'c.first_name', 'c.last_name',
      'c.address_line1 as customer_address_line1', 'c.zip as customer_zip', 'c.city as customer_city',
      'c.latitude as customer_latitude', 'c.longitude as customer_longitude');
  if (!rows.length) return { at: 'none' };
  if (new Set(rows.map(homeOf)).size > 1) return { at: 'unsure' };
  const row = rows.find(({ id }) => id === known) || rows[0];
  const place = extractDestination(row);
  return { at: 'visit', visit: { id: row.id, customerId: row.customer_id, staffId: tech.id,
    customerName: [row.first_name, row.last_name].filter(Boolean).join(' '), ...(place ? { lat: place.lat, lng: place.lng } : {}) } };
}

module.exports = { visitHere };
