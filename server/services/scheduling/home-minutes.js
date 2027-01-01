'use strict';

const { serviceDurationMinutes } = require('../service-library');
const { isTermiteCheck, termiteCheckMinutes } = require('./service-time-standards');
const { etDateString } = require('../../utils/datetime-et');

/**
 * How long a service being booked runs at this home. A termite station check goes by the home's own stations, as the route plans it
 * (owner 2027-01-01), and never under the length in Services: the first visit puts the stations in. Every other service keeps that length.
 */
async function homeServiceMinutes(conn, service, { customerId, propertyId } = {}) {
  const base = serviceDurationMinutes(service || null);
  if (!customerId || !isTermiteCheck(service?.name)) return base;
  const visit = { customer_id: customerId, property_id: propertyId || null, service_type: service.name, scheduled_date: etDateString() };
  await require('../property-sizing-sync').attachPropertySizing(conn, [visit]);
  return visit.property_sizing?.termiteStations ? Math.max(base, termiteCheckMinutes(visit.property_sizing)) : base;
}

module.exports = { homeServiceMinutes };
