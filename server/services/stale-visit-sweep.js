/**
 * Past-dated visits that are still open (pending/confirmed/en_route/on_site): the one definition, read by the overdue-visit
 * alerts (attention-bell-kinds.js, one per stop), the follow-ups lists, the Monday review and the lead-to-cash checks.
 * The July 2026 audit found 250 of them with no surface listing them anywhere.
 *
 * The nightly "Stale visits need attention" alert that lived here listed the same visits as the overdue-visit alerts and
 * is gone (owner 2027-01-01, "one overdue-visit list"). Reads only: closing a visit out stays a person's call.
 */

const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');

const OPEN_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];

function applyStaleVisitEligibility(query, today, tableAlias = null) {
  const { heldVisitSubquery } = require('./street-level-hold');
  const { INTERNAL_TEST_CUSTOMER_IDS } = require('./internal-test-customers');
  const col = (name) => (tableAlias ? `${tableAlias}.${name}` : name);
  const tableRef = tableAlias || 'scheduled_services';
  require('./visit-hold').excludeHeld(query.whereIn(col('status'), OPEN_STATUSES), tableRef)
    .where(col('scheduled_date'), '<', today)
    .where((q) => q.whereNotNull(col('customer_id')).orWhereNull(col('reservation_expires_at')))
    .whereNotExists(function unclearedAddressHold() {
      heldVisitSubquery(this, tableRef);
    });
  if (INTERNAL_TEST_CUSTOMER_IDS.length) {
    query.where((q) => q.whereNull(col('customer_id')).orWhereNotIn(col('customer_id'), INTERNAL_TEST_CUSTOMER_IDS));
  }
  return query;
}

// Query failures propagate: a broken read must never look like "nothing is open".
async function findStaleVisits(now = new Date()) {
  // scheduled_date is an ET wall-clock DATE — compare it to an ET calendar
  // date string, never a UTC instant (a JS timestamp cutoff would flag a
  // visit on its own scheduled evening once UTC rolls past midnight).
  const today = etDateString(now);
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  const rows = await applyStaleVisitEligibility(db('scheduled_services'), today, null)
    .select('id', 'status', 'scheduled_date', 'customer_id');
  return rows.filter((row) => !isInternalTestCustomerId(row.customer_id));
}

// Plain DATE columns come back from pg as Date objects — normalize to the
// YYYY-MM-DD string.
function dateOnly(value) {
  return value ? String(value instanceof Date ? value.toISOString() : value).slice(0, 10) : null;
}

function countsByStatus(visits) {
  const counts = {};
  for (const status of OPEN_STATUSES) counts[status] = 0;
  for (const v of visits) {
    if (counts[v.status] == null) counts[v.status] = 0;
    counts[v.status] += 1;
  }
  return counts;
}

function oldestDate(visits) {
  let oldest = null;
  for (const v of visits) {
    const d = dateOnly(v.scheduled_date);
    if (d && (!oldest || d < oldest)) oldest = d;
  }
  return oldest;
}

module.exports = {
  OPEN_STATUSES,
  applyStaleVisitEligibility,
  _private: { findStaleVisits, countsByStatus, oldestDate },
};
