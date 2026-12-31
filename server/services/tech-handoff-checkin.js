'use strict';

/**
 * Post-First-New-Tech Visit Internal Check-In ($0/mo, zero customer messages).
 *
 * Scans completed recurring visits assigned to a non-admin technician over a
 * rolling 2-day ET window (catching visits marked completed after the 6:15 PM
 * sweep), plus older visits closed out inside that window. Compares strictly against prior completed visits so same-day repeat
 * visits still trigger once on the first visit, and deduplicates permanently by
 * visit ID so handled check-ins never re-open on retries.
 */

const defaultDb = require('../models/db');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { completedSince } = require('./visit-completed-since');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isPlanSeriesRow } = require('./recurring-series-cancel-reseed');
const { raiseAdminAlert } = require('./admin-alert-compose');

const DEDUPE_PREFIX = 'tech-handoff-checkin:';
const ALERT_CATEGORY = 'service';
const ALERT_DONE_WHEN = 'handoff_checked_in';
const ROLLING_WINDOW_DAYS = 1;

function visitOrderTuple(v) {
  const dateStr = dateOnlyString(v?.scheduled_date) || '';
  const completedStr = v?.completed_at ? new Date(v.completed_at).toISOString() : '';
  return `${dateStr}|${String(v?.window_start || '')}|${completedStr}|${String(v?.id || '')}`;
}

function isStrictlyEarlierVisit(candidatePrior, visit) {
  if (!candidatePrior || String(candidatePrior.id) === String(visit.id)) return false;
  return visitOrderTuple(candidatePrior) < visitOrderTuple(visit);
}

async function loadRecentNonAdminRecurringVisits(database, sinceDateEt, todayEt) {
  const rows = await database('scheduled_services as s')
    .join('technicians as t', 't.id', 's.technician_id')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where((q) => q.where('s.scheduled_date', '>=', sinceDateEt).orWhere(completedSince(sinceDateEt)))
    .where('s.scheduled_date', '<=', todayEt)
    .where('s.status', 'completed')
    .whereRaw('(s.is_recurring = true OR (s.is_recurring IS NULL AND s.recurring_parent_id IS NOT NULL))')
    .whereNotNull('s.customer_id')
    .whereNotNull('s.technician_id')
    .whereRaw("LOWER(COALESCE(t.role, '')) <> 'admin'")
    .select(
      's.id',
      's.customer_id',
      's.technician_id',
      's.scheduled_date',
      's.window_start',
      's.completed_at',
      's.is_recurring',
      's.recurring_parent_id',
      's.is_callback',
      's.followup_included',
      's.service_type',
      't.name as technician_name',
      'c.first_name',
      'c.last_name',
    );
  return rows
    .filter((row) => isPlanSeriesRow(row) && !isInternalTestCustomerId(row.customer_id))
    .sort((a, b) => (visitOrderTuple(a) < visitOrderTuple(b) ? -1 : 1));
}

async function loadCompletedHistoryByCustomer(database, customerIds) {
  if (!customerIds.length) return new Map();
  const rows = await database('scheduled_services')
    .whereIn('customer_id', customerIds)
    .where('status', 'completed')
    .whereNotNull('technician_id')
    .select('id', 'customer_id', 'technician_id', 'scheduled_date', 'window_start', 'completed_at', 'is_recurring', 'recurring_parent_id', 'is_callback', 'followup_included');

  const map = new Map();
  for (const row of rows || []) {
    const cid = String(row.customer_id);
    if (!map.has(cid)) map.set(cid, []);
    map.get(cid).push(row);
  }
  return map;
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
  const sinceDateEt = etDateString(addETDays(parseETDateTime(`${todayEt}T12:00:00`), -ROLLING_WINDOW_DAYS));
  const visits = await loadRecentNonAdminRecurringVisits(database, sinceDateEt, todayEt);
  const customerIds = [...new Set(visits.map((v) => String(v.customer_id)))];
  const historyByCustomer = await loadCompletedHistoryByCustomer(database, customerIds);

  let flagged = 0;
  let skipped = 0;
  const alertedPairs = new Set();

  for (const visit of visits) {
    const cid = String(visit.customer_id);
    const tid = String(visit.technician_id);
    const pairKey = `${cid}:${tid}`;
    const priorVisits = (historyByCustomer.get(cid) || []).filter((p) => isStrictlyEarlierVisit(p, visit));
    const hadDifferentTechPrior = priorVisits.some((p) => String(p.technician_id) !== tid);
    const hadSameTechPrior = priorVisits.some((p) => String(p.technician_id) === tid && isPlanSeriesRow(p));

    if (!hadDifferentTechPrior || hadSameTechPrior || alertedPairs.has(pairKey)) {
      skipped += 1;
      continue;
    }

    alertedPairs.add(pairKey);
    const custLabel = shortCustomerLabel(visit);
    const techFirst = shortTechFirstName(visit);
    const dedupeKey = `${DEDUPE_PREFIX}${visit.id}`;
    const detail = [
      `${custLabel} completed their first recurring visit with ${techFirst} (${visit.service_type || 'Recurring service'}).`,
      'Call or text within 48 hours to confirm everything went smoothly.',
    ].join('\n');

    const alert = await raiseAdminAlert(ALERT_CATEGORY, {
      area: 'Customers',
      action: 'Check in after first visit with new technician',
      why: 'Customer finished their first recurring visit with a new technician.',
      severity: 'needs-you',
      link: `/admin/customers?customerId=${encodeURIComponent(visit.customer_id)}`,
      subject: { type: 'visit', id: String(visit.id) },
      doneWhen: ALERT_DONE_WHEN,
      who: 'person',
    }, {
      dedupeKey,
      dedupeOpenOnly: false,
      bellDefault: true,
      detail,
      metadata: {
        source: 'tech-handoff-checkin',
        visitId: String(visit.id),
        customerId: cid,
        technicianId: tid,
        dateEt: todayEt,
      },
    });
    if (alert && !alert.suppressed) flagged += 1;
    else skipped += 1;
  }

  return { dateEt: todayEt, scanned: visits.length, flagged, skipped };
}

module.exports = {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  runTechHandoffCheckin,
};
