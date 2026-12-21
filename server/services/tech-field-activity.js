'use strict';

// Apply to a technicians query. A trip may still be active after its scheduled date.
// Off-duty staff can open their own records. Sending a win separately requires an active shift.
function whereFieldIdle(query, conn, id, now) {
  const cutoff = new Date(now.getTime() - 10 * 60 * 1000);
  const stop = conn('scheduled_services').where({ technician_id: id })
    .where((q) => q.whereIn('status', ['en_route', 'on_site']).orWhereIn('track_state', ['en_route', 'on_property']))
    .where((q) => q.whereNull('status').orWhereNotIn('status', ['completed', 'cancelled', 'skipped', 'no_show']));
  query.whereNotExists(conn('time_entries').where({ technician_id: id, status: 'active' })
    .whereIn('entry_type', ['break', 'drive', 'job']))
    .whereNotExists(stop)
    .whereNotExists(conn('tech_status').where('tech_id', id).whereIn('status', ['driving', 'en_route'])
      .where('location_updated_at', '>=', cutoff))
    .whereNotExists(conn('vehicle_locations as v').whereColumn('v.bouncie_imei', 'technicians.bouncie_imei')
      .where('v.speed_mph', '>', 5).whereRaw('v.ignition IS NOT FALSE').where('v.reported_at', '>=', cutoff)
      .whereRaw('(technicians.bouncie_imei_changed_at IS NULL OR (v.updated_at > technicians.bouncie_imei_changed_at AND v.reported_at > technicians.bouncie_imei_changed_at))'));
}

module.exports = { whereFieldIdle };
