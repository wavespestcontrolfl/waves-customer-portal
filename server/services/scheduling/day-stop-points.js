'use strict';

/**
 * Every timed stop still to run between two dates, with where it is: what a drive estimate at a fixed time needs.
 * The visit's own pin comes first, then its property's, then the customer's, unless the visit is
 * stamped with a different address: no pin beats the wrong house. Reads only.
 */
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');
const { stampedDivergesSql } = require('../stamped-address');
const { dateOnlyString } = require('../../utils/date-only');
const { DAY_OPEN } = require('../auto-dispatch/candidate-slots');

const hhmmToMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

function stopPoint(row) {
  const pairs = [
    [row.lat, row.lng],
    [row.property_latitude, row.property_longitude],
    [row.customer_latitude, row.customer_longitude],
  ];
  for (const [la, ln] of pairs) {
    const lat = Number(la);
    const lng = Number(ln);
    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) return { lat, lng };
  }
  return null;
}

/** [{ id, visitId, technicianId, date, startMin, point, city, zip }]; an estimate hold that ran out is not a stop. `ids`: exactly those visits, timed or not. */
async function loadDayStopPoints(conn, { dateFrom, dateTo, ids = null }) {
  const home = (column) => conn.raw(`CASE WHEN NOT ${stampedDivergesSql('ss', 'c')} THEN c.${column} END as customer_${column}`);
  const rows = await conn('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id').leftJoin('customer_properties as p', 'p.id', 'ss.property_id')
    .whereBetween('ss.scheduled_date', [dateFrom, dateTo])
    .where((q) => q.whereNull('ss.status').orWhereNotIn('ss.status', [...NOT_A_ROUTE_STOP_STATUSES, 'completed']))
    .where((q) => (ids ? q.whereIn('ss.id', ids)
      : q.whereNotNull('ss.window_start').where((held) => held.whereNull('ss.reservation_expires_at').orWhereRaw('ss.reservation_expires_at > NOW()'))))
    .select('ss.id', 'ss.visit_id', 'ss.technician_id', 'ss.scheduled_date', 'ss.window_start', 'ss.lat', 'ss.lng',
      'p.latitude as property_latitude', 'p.longitude as property_longitude', home('latitude'), home('longitude'),
      'ss.service_address_city', 'p.city as property_city', 'c.city as customer_city',
      'ss.service_address_zip', 'p.zip as property_zip', home('zip'));
  return (rows || []).map((r) => ({
    id: String(r.id), visitId: r.visit_id ? String(r.visit_id) : null,
    technicianId: r.technician_id ? String(r.technician_id) : null,
    date: dateOnlyString(r.scheduled_date) || '', startMin: hhmmToMin(r.window_start) ?? DAY_OPEN, point: stopPoint(r),
    city: r.service_address_city || r.property_city || r.customer_city || null,
    zip: r.service_address_zip || r.property_zip || r.customer_zip || null,
  }));
}

module.exports = { loadDayStopPoints, stopPoint };
