'use strict';

// GPS sets arrival, so a stop nobody closes stays open for weeks. Real stops finish inside this
// limit; past it, an open stop is unfinished paperwork, not field work.
const OPEN_STOP_HOURS = 4;

// Apply to a scheduled_services query. Judge the stop by when it started, never by its scheduled
// date: an overdue trip may still be under way. A status set without a start time uses its last change.
function whereStopUnderWay(query, now) {
  query.whereRaw('COALESCE(GREATEST(scheduled_services.en_route_at, scheduled_services.arrived_at), scheduled_services.updated_at) > ?',
    [new Date(now.getTime() - OPEN_STOP_HOURS * 60 * 60 * 1000)]);
}

// The four signs of field work. Each reads one technician; truckMoving joins the outer technicians row.
function fieldActivity(conn, id, now) {
  const cutoff = new Date(now.getTime() - 10 * 60 * 1000);
  return {
    timer: conn('time_entries').where({ technician_id: id, status: 'active' }).whereIn('entry_type', ['break', 'drive', 'job']),
    stop: conn('scheduled_services').where({ technician_id: id })
      .where((q) => q.whereIn('status', ['en_route', 'on_site']).orWhereIn('track_state', ['en_route', 'on_property']))
      .where((q) => q.whereNull('status').orWhereNotIn('status', ['completed', 'cancelled', 'skipped', 'no_show']))
      .modify(whereStopUnderWay, now),
    driving: conn('tech_status').where('tech_id', id).whereIn('status', ['driving', 'en_route'])
      .where('location_updated_at', '>=', cutoff),
    truckMoving: conn('vehicle_locations as v').whereColumn('v.bouncie_imei', 'technicians.bouncie_imei')
      .where('v.speed_mph', '>', 5).whereRaw('v.ignition IS NOT FALSE').where('v.reported_at', '>=', cutoff)
      .whereRaw('(technicians.bouncie_imei_changed_at IS NULL OR (v.updated_at > technicians.bouncie_imei_changed_at AND v.reported_at > technicians.bouncie_imei_changed_at))'),
  };
}

// Apply to a technicians query.
// Off-duty staff can open their own records. Sending a win separately requires an active shift.
function whereFieldIdle(query, conn, id, now) {
  Object.values(fieldActivity(conn, id, now)).forEach((sign) => query.whereNotExists(sign));
}

// Why whereFieldIdle says no, as { kind, since? }. The signs a person can clear come first.
// Never names the customer. Null when the activity ended between the two reads.
async function readFieldPauseReason(conn, id, now) {
  const { timer, stop, driving, truckMoving } = fieldActivity(conn, id, now);
  const entry = await timer.orderBy('clock_in').first('entry_type', 'clock_in');
  if (entry) return { kind: entry.entry_type, since: entry.clock_in };
  if (await stop.first('id')) return { kind: 'stop' };
  if (await driving.first('tech_id')) return { kind: 'driving' };
  const moving = await conn('technicians').where({ id }).whereExists(truckMoving).first('id');
  return moving ? { kind: 'truck' } : null;
}

module.exports = { whereFieldIdle, whereStopUnderWay, readFieldPauseReason };
