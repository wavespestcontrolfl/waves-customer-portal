/**
 * The visits a customer reads as one appointment: same customer, date, start, technician and home, each booked as its
 * own visit. The confirmation and reminder texts already speak for all of them at once (sameReminderBucketExpr), so the
 * page behind their link lists them, one confirm covers them, and no link moves only one of them.
 */
const LIVE = ['pending', 'confirmed', 'en_route', 'on_site'];

// Same property + technician bucket (matches the reminder triggers in migration
// 20261201180000_reminder_same_property_tech_bucket.js): multi-property
// accounts and two different technicians arriving at the same hour must never
// merge into one reminder or suppress each other's reminders.
function sameReminderBucketExpr(targetAlias, otherAlias) {
  return `${targetAlias}.technician_id IS NOT DISTINCT FROM ${otherAlias}.technician_id AND (`
    + `CASE WHEN ${targetAlias}.property_id IS NOT NULL OR ${otherAlias}.property_id IS NOT NULL `
    + `THEN ${targetAlias}.property_id IS NOT DISTINCT FROM ${otherAlias}.property_id `
    + `ELSE LOWER(TRIM(COALESCE(${targetAlias}.service_address_line1, ''))) = LOWER(TRIM(COALESCE(${otherAlias}.service_address_line1, ''))) `
    + `AND LOWER(TRIM(COALESCE(${targetAlias}.service_address_line2, ''))) = LOWER(TRIM(COALESCE(${otherAlias}.service_address_line2, ''))) `
    + `AND LEFT(TRIM(COALESCE(${targetAlias}.service_address_zip, '')), 5) = LEFT(TRIM(COALESCE(${otherAlias}.service_address_zip, '')), 5) END)`;
}

/**
 * The live visits of this visit's slot, this one included, oldest booking first. Fewer than two = it stands alone.
 * A visit still in a legacy group (visit_id) is not looked at: visit-groups.js owns those. `forUpdate` locks the rows
 * (the caller holds the stop lock).
 */
async function sameSlotVisits(conn, visitId, { forUpdate = false } = {}) {
  if (!visitId) return [];
  const query = require('./visit-hold').excludeHeld(conn('scheduled_services as ss')
    .joinRaw('JOIN scheduled_services me ON me.id = ? AND me.customer_id = ss.customer_id AND me.scheduled_date = ss.scheduled_date '
      + `AND me.window_start = ss.window_start AND ${sameReminderBucketExpr('me', 'ss')}`, [visitId]), 'ss')
    .whereNull('ss.visit_id').whereNull('me.visit_id').whereNull('ss.reservation_expires_at')
    .whereIn('ss.status', LIVE)
    .orderBy(['ss.created_at', 'ss.id']);
  if (forUpdate) query.forUpdate('ss');
  const rows = await query.select('ss.id', 'ss.service_type', 'ss.status', 'ss.source_action', 'ss.customer_confirmed',
    'ss.scheduled_date', 'ss.window_start', 'ss.window_end', 'ss.technician_id', 'ss.prep_template_key');
  return rows.some((row) => String(row.id) === String(visitId)) ? rows : [];
}

module.exports = { sameReminderBucketExpr, sameSlotVisits };
