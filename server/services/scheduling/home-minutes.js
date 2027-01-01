'use strict';

const { serviceDurationMinutes } = require('../service-library');
const { isTermiteCheck, termiteCheckMinutes } = require('./service-time-standards');
const { etDateString } = require('../../utils/datetime-et');

/**
 * How long each service being booked runs at this home, in the order given. A termite station check goes by the home's own stations, as the
 * route plans it (owner 2027-01-01), and never under the length in Services: the first visit puts the stations in. Every other service keeps
 * that length. The home is read once.
 */
async function homeServiceMinutes(conn, services, { customerId, propertyId } = {}) {
  const visitOf = (service) => ({ customer_id: customerId, property_id: propertyId || null, service_type: service.name, scheduled_date: etDateString() });
  const visits = services.map((service) => (customerId && isTermiteCheck(service?.name) ? visitOf(service) : null));
  const checks = visits.filter(Boolean);
  if (checks.length) await require('../property-sizing-sync').attachPropertySizing(conn, checks);
  return services.map((service, i) => {
    const base = serviceDurationMinutes(service || null);
    const sizing = visits[i]?.property_sizing;
    return sizing?.termiteStations ? Math.max(base, termiteCheckMinutes(sizing)) : base;
  });
}

module.exports = { homeServiceMinutes };
