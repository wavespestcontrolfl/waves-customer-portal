'use strict';

/**
 * Post-First-New-Tech Visit Internal Check-In ($0/mo, zero customer messages).
 *
 * Reuses lastVisitTechRelation() (server/services/last-visit-tech.js) after
 * today's completed recurring visits assigned to a non-admin technician. When
 * a recurring customer just had their first visit with a different technician,
 * raises one internal office follow-up alert so staff can check in within 48h.
 */

const defaultDb = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { lastVisitTechRelation } = require('./last-visit-tech');
const { raiseAdminAlert } = require('./admin-alert-compose');

const DEDUPE_PREFIX = 'tech-handoff-checkin:';
const ALERT_CATEGORY = 'service';
const ALERT_DONE_WHEN = 'handoff_checked_in';

async function loadTodayNonAdminRecurringVisits(database, todayEt) {
  const rows = await database('scheduled_services as s')
    .join('technicians as t', 't.id', 's.technician_id')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.scheduled_date', todayEt)
    .where('s.status', 'completed')
    .where('s.is_recurring', true)
    .whereNotNull('s.customer_id')
    .whereNotNull('s.technician_id')
    .whereRaw("LOWER(COALESCE(t.role, '')) <> 'admin'")
    .select(
      's.id',
      's.customer_id',
      's.technician_id',
      's.is_recurring',
      's.service_type',
      't.name as technician_name',
      'c.first_name',
      'c.last_name',
    );
  return rows.filter((row) => !isInternalTestCustomerId(row.customer_id));
}

function shortCustomerLabel(row) {
  const first = String(row?.first_name || '').trim() || 'Customer';
  const lastInitial = String(row?.last_name || '').trim().slice(0, 1).toUpperCase();
  return lastInitial ? `${first} ${lastInitial}.` : first;
}

function shortTechFirstName(row) {
  const parts = String(row?.technician_name || '').trim().split(/\s+/);
  return parts[0] || 'the new technician';
}

async function runTechHandoffCheckin({ now = new Date(), database = defaultDb } = {}) {
  const todayEt = etDateString(now);
  const visits = await loadTodayNonAdminRecurringVisits(database, todayEt);

  let flagged = 0;
  let skipped = 0;
  for (const visit of visits) {
    const relation = await lastVisitTechRelation(visit, database);
    if (!relation?.isNewTechForCustomer) {
      skipped += 1;
      continue;
    }

    const custLabel = shortCustomerLabel(visit);
    const techFirst = shortTechFirstName(visit);
    const dedupeKey = `${DEDUPE_PREFIX}${visit.id}`;
    const detail = [
      `${custLabel} completed their first recurring visit with ${techFirst} today (${visit.service_type || 'Recurring service'}).`,
      'Call or text within 48 hours to confirm everything went smoothly.',
    ].join('\n');

    await raiseAdminAlert(ALERT_CATEGORY, {
      area: 'Customers',
      action: 'Check in after first visit with new technician',
      why: `${custLabel} finished their first recurring visit with ${techFirst} today.`,
      severity: 'fyi',
      link: `/admin/customers?customerId=${encodeURIComponent(visit.customer_id)}`,
      subject: { type: 'visit', id: String(visit.id) },
      doneWhen: ALERT_DONE_WHEN,
      who: 'person',
    }, {
      dedupeKey,
      dedupeOpenOnly: true,
      bellDefault: true,
      detail,
      metadata: {
        source: 'tech-handoff-checkin',
        visitId: String(visit.id),
        customerId: String(visit.customer_id),
        technicianId: String(visit.technician_id),
        dateEt: todayEt,
      },
    });
    flagged += 1;
  }

  return { dateEt: todayEt, scanned: visits.length, flagged, skipped };
}

module.exports = {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  runTechHandoffCheckin,
};
