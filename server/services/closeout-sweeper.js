'use strict';

/**
 * 6:00 PM ET Closeout & Cash-Leak Sweeper (owner 2026-12-01 "go phase 1").
 *
 * Internal-only ($0 spend, 0 new gates, zero customer texts/emails/calls):
 *   1. Detects today's stops still in on_site / confirmed after their arrival
 *      window ended and posts ONE daily staff-only tech_notifications reminder
 *      per affected technician.
 *   2. Detects completed non-prepay, non-callback, non-void-held visits from
 *      the last 7 days with estimated_price > 0 and no non-void invoice.
 *   3. Raises ONE self-closing admin bell summarizing open closeout / unbilled
 *      counts, or closes prior bells when zero remain.
 */

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isAlwaysFreeServiceType } = require('./no-cost-visit-types');
const { isAssignable } = require('./technician-eligibility');
const { INVOICE_BACKED_DISPOSITIONS, deadInvoiceStatuses } = require('./billing-recovery-bill');
const { autopayActivePredicate } = require('./autopay-eligibility');
const { isMembershipTier, membershipDuesCoverVisit, monthlyDuesCollected } = require('./billing-lane');
const { NOTIFICATION_TYPE: OPEN_VISIT_NUDGE_TYPE, dedupeKeyFor: openVisitNudgeDedupeKey } = require('./tech-open-visit-nudge');

const CLOSEOUT_DEDUPE_PREFIX = 'closeout-sweeper';
const ARRIVAL_WINDOW_MINUTES = 120;
const STUCK_STATUSES = Object.freeze(['on_site', 'confirmed']);

// Mirrors Billing Recovery's invoice-or-packet predicate (aliases: `sr`, `ss`)
// so shared combined-visit invoices and service-record invoices never count as leaks.
const HAS_INVOICE_SQL = `(EXISTS (
  SELECT 1 FROM invoices i
  WHERE (i.service_record_id = sr.id OR i.scheduled_service_id = ss.id)
    AND LOWER(COALESCE(i.status, '')) <> 'void'
) OR EXISTS (
  SELECT 1 FROM visit_completion_packet_items pi
  JOIN visit_completion_packets p ON p.id = pi.packet_id
  WHERE p.visit_id = ss.visit_id AND pi.scheduled_service_id = ss.id
    AND pi.service_record_id = sr.id
))`;

function visitWindowEnd(row) {
  const day = String(row?.scheduled_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const endClock = /^\d{2}:\d{2}/.test(String(row.window_end || '')) ? String(row.window_end).slice(0, 5) : null;
  if (endClock) return parseETDateTime(`${day}T${endClock}`);
  const startClock = /^\d{2}:\d{2}/.test(String(row.window_start || '')) ? String(row.window_start).slice(0, 5) : null;
  if (startClock) {
    const startAt = parseETDateTime(`${day}T${startClock}`);
    return startAt ? new Date(startAt.getTime() + ARRIVAL_WINDOW_MINUTES * 60 * 1000) : null;
  }
  return parseETDateTime(`${day}T17:00`);
}

function isVisitWindowEnded(row, now = new Date()) {
  const endAt = visitWindowEnd(row);
  return Boolean(endAt && !Number.isNaN(endAt.getTime()) && endAt.getTime() <= now.getTime());
}

function isMonthlyDuesCoveredCandidate(row) {
  if (!row || row.is_recurring !== true) return false;
  if (!(Number(row.customer_monthly_rate || 0) > 0)) return false;
  const mode = row.customer_billing_mode || null;
  return mode === 'monthly_membership' || (!mode && isMembershipTier(row.customer_waveguard_tier));
}

function isVisitCoveredByMembershipDues(row, { duesCollected = false, autopayActive = false } = {}) {
  if (!duesCollected && !autopayActive) return false;
  return membershipDuesCoverVisit({
    visitIsPayerBilled: false,
    perApplicationBilling: row.customer_billing_mode === 'per_application',
    annualPrepayBilling: row.customer_billing_mode === 'annual_prepay',
    customerAutopayActive: autopayActive,
    duesCollectedThisMonth: duesCollected,
    hasVisitPrice: Number(row.estimated_price || 0) > 0,
    isRecurring: row.is_recurring === true,
    waveguardTier: row.customer_waveguard_tier,
    monthlyRate: row.customer_monthly_rate,
    billingMode: row.customer_billing_mode || null,
  });
}

function isUnbilledNonPrepayVisit(row) {
  if (!row || isInternalTestCustomerId(row.customer_id)) return false;
  if (String(row.status || '').toLowerCase() !== 'completed') return false;
  if (Number(row.estimated_price || 0) <= 0) return false;
  if (row.annual_prepay_term_id || row.prepaid_at || row.prepaid_method || Number(row.prepaid_amount || 0) > 0) return false;
  if (row.is_callback === true || row.followup_included === true) return false;
  if (row.held_at && !row.hold_released_at) return false;
  if (isAlwaysFreeServiceType(row.service_type)) return false;
  return !isVisitCoveredByMembershipDues(row, {
    autopayActive: Boolean(row.autopay_active),
    duesCollected: Boolean(row.dues_collected_this_month),
  });
}

function buildCloseoutWhy(stuckCount, unbilledCount, unbilledDollars) {
  const parts = [];
  if (stuckCount > 0) parts.push(`${stuckCount} open stop${stuckCount === 1 ? '' : 's'} past window`);
  if (unbilledCount > 0) parts.push(`${unbilledCount} unbilled completed stop${unbilledCount === 1 ? '' : 's'} ($${Math.round(unbilledDollars)})`);
  const sentence = `${parts.join(' and ')} need closeout.`;
  return cutAtWord(sentence, MAX_WHY_CHARS);
}

async function loadStuckVisits(conn, today, now) {
  const rows = await conn('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .whereRaw('ss.scheduled_date::text = ?', [today])
    .whereIn('ss.status', STUCK_STATUSES)
    .whereNull('c.deleted_at')
    .where((q) => q.whereNull('ss.held_at').orWhereNotNull('ss.hold_released_at'))
    .select(
      'ss.id',
      'ss.customer_id',
      'ss.technician_id',
      conn.raw('ss.scheduled_date::text as scheduled_date'),
      conn.raw('ss.window_start::text as window_start'),
      conn.raw('ss.window_end::text as window_end'),
      'ss.status',
      'ss.service_type',
      'ss.estimated_price',
    );
  return (rows || []).filter((r) => !isInternalTestCustomerId(r.customer_id) && isVisitWindowEnded(r, now));
}

async function loadUnbilledCompletedVisits(conn, today, now = new Date()) {
  const lookbackStart = etDateString(addETDays(new Date(`${today}T12:00:00Z`), -7));
  const autopay = autopayActivePredicate(now);
  const rows = await conn('scheduled_services as ss')
    .leftJoin('customers as c', 'c.id', 'ss.customer_id')
    .leftJoin({ sr: 'service_records' }, 'sr.scheduled_service_id', 'ss.id')
    .leftJoin({ d: 'visit_billing_dispositions' }, 'd.scheduled_service_id', 'ss.id')
    .leftJoin({ di: 'invoices' }, 'di.id', 'd.invoice_id')
    .where('ss.status', 'completed')
    .whereRaw('ss.scheduled_date::text >= ?', [lookbackStart])
    .whereRaw('ss.scheduled_date::text <= ?', [today])
    .where('ss.estimated_price', '>', 0)
    .whereNull('ss.annual_prepay_term_id')
    .whereNull('ss.prepaid_at')
    .whereNull('ss.prepaid_method')
    .whereNull('c.deleted_at')
    .whereRaw('COALESCE(ss.prepaid_amount, 0) = 0')
    .whereRaw('COALESCE(ss.is_callback, false) = false')
    .whereRaw('COALESCE(ss.followup_included, false) = false')
    .where((q) => q.whereNull('ss.held_at').orWhereNotNull('ss.hold_released_at'))
    .where(function notSettledByDisposition() {
      this.whereNull('d.id').orWhere(function staleInvoiceDisposition() {
        this.whereIn('d.disposition', INVOICE_BACKED_DISPOSITIONS)
          .where(function deadInvoice() { this.whereNull('di.id').orWhereIn('di.status', deadInvoiceStatuses()); });
      });
    })
    .whereRaw(`NOT ${HAS_INVOICE_SQL}`)
    .whereRaw(`(NOT ${autopay.sql} OR c.billing_mode IN ('per_application', 'per_visit', 'one_time'))`, [autopay.binding])
    .select(
      'ss.id',
      'ss.customer_id',
      'ss.technician_id',
      conn.raw('ss.scheduled_date::text as scheduled_date'),
      'ss.status',
      'ss.service_type',
      'ss.estimated_price',
      'ss.is_recurring',
      'ss.annual_prepay_term_id',
      'ss.prepaid_at',
      'ss.prepaid_method',
      'ss.prepaid_amount',
      'ss.is_callback',
      'ss.followup_included',
      'ss.held_at',
      'ss.hold_released_at',
      'c.billing_mode as customer_billing_mode',
      'c.waveguard_tier as customer_waveguard_tier',
      'c.monthly_rate as customer_monthly_rate',
    );
  const candidates = (rows || []).filter(isUnbilledNonPrepayVisit);
  const duesCache = new Map();
  const unbilled = [];
  for (const row of candidates) {
    if (isMonthlyDuesCoveredCandidate(row) && row.customer_id) {
      const schedDate = String(row.scheduled_date || '').slice(0, 10);
      const visitDate = /^\d{4}-\d{2}-\d{2}$/.test(schedDate) ? new Date(`${schedDate}T12:00:00Z`) : now;
      const monthKey = etDateString(visitDate).slice(0, 7);
      const cacheKey = `${row.customer_id}:${monthKey}`;
      let duesCollected = duesCache.get(cacheKey);
      if (duesCollected === undefined) {
        try {
          duesCollected = await monthlyDuesCollected(conn, row.customer_id, visitDate);
        } catch {
          duesCollected = false;
        }
        duesCache.set(cacheKey, duesCollected);
      }
      if (isVisitCoveredByMembershipDues(row, { duesCollected, autopayActive: false })) continue;
    }
    unbilled.push(row);
  }
  return unbilled;
}

async function notifyTechniciansForStuckStops(conn, stuckVisits, today) {
  const byTech = new Map();
  for (const row of stuckVisits) {
    if (!row.technician_id) continue;
    if (!byTech.has(row.technician_id)) byTech.set(row.technician_id, []);
    byTech.get(row.technician_id).push(row);
  }
  let notified = 0;
  for (const [techId, visits] of byTech.entries()) {
    const tech = await conn('technicians').where({ id: techId }).first('id', 'employment_status', 'field_dispatchable');
    if (!isAssignable(tech)) continue;
    const dedupeKey = openVisitNudgeDedupeKey(techId, today);
    const count = visits.length;
    const headline = `${count} visit${count === 1 ? '' : 's'} from today still open`;
    const [inserted] = await conn('tech_notifications')
      .insert({
        technician_id: techId,
        type: OPEN_VISIT_NUDGE_TYPE,
        dedupe_key: dedupeKey,
        message: `${headline} — tap to close or voice-fill.`,
        payload: JSON.stringify({
          headline,
          scheduled_date: today,
          visit_ids: visits.map((v) => String(v.id)),
          count,
          link: '/tech',
        }),
      })
      .onConflict('dedupe_key')
      .ignore()
      .returning('id');
    if (inserted) notified += 1;
  }
  return notified;
}

async function settleOpenCloseoutBells(conn, now) {
  const openRows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${CLOSEOUT_DEDUPE_PREFIX}:%`])
    .select('id');
  if (!openRows.length) return 0;
  const donePatch = NotificationService._private.doneColumns({
    by: 'closeout-sweeper',
    resolution: 'All open stops closed and billed',
    at: now,
    keepExisting: true,
    conn,
  });
  await conn('notifications')
    .whereIn('id', openRows.map((r) => r.id))
    .whereNull('done_at')
    .update(donePatch);
  return openRows.length;
}

async function loadPriorOpenCloseoutBellIds(conn, todayKey) {
  const rows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${CLOSEOUT_DEDUPE_PREFIX}:%`])
    .whereRaw("metadata->>'dedupeKey' <> ?", [todayKey])
    .select('id');
  return (rows || []).map((r) => r.id);
}

async function closePriorCloseoutBells(conn, priorIds, now) {
  if (!priorIds.length) return 0;
  const donePatch = NotificationService._private.doneColumns({
    by: 'closeout-sweeper',
    resolution: 'Superseded by newer closeout summary',
    at: now,
    keepExisting: true,
    conn,
  });
  await conn('notifications')
    .whereIn('id', priorIds)
    .whereNull('done_at')
    .update(donePatch);
  return priorIds.length;
}

async function runCloseoutSweep({ now = new Date(), conn = db } = {}) {
  const today = etDateString(now);
  const [stuckVisits, unbilledVisits] = await Promise.all([
    loadStuckVisits(conn, today, now),
    loadUnbilledCompletedVisits(conn, today, now),
  ]);

  if (!stuckVisits.length && !unbilledVisits.length) {
    const closedBells = await settleOpenCloseoutBells(conn, now);
    return { skipped: false, stuckCount: 0, unbilledCount: 0, techNotified: 0, alerted: false, closedBells };
  }

  const todayKey = `${CLOSEOUT_DEDUPE_PREFIX}:${today}`;
  const priorBellIds = await loadPriorOpenCloseoutBellIds(conn, todayKey);
  const techNotified = stuckVisits.length
    ? await notifyTechniciansForStuckStops(conn, stuckVisits, today)
    : 0;
  const unbilledDollars = unbilledVisits.reduce((sum, r) => sum + Number(r.estimated_price || 0), 0);
  const why = buildCloseoutWhy(stuckVisits.length, unbilledVisits.length, unbilledDollars);
  const spec = {
    area: 'Schedule',
    action: 'Close out open stops and unbilled visits',
    why,
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'check', id: 'closeout-sweeper' },
    doneWhen: 'closeout_sweeper_resolved',
    link: '/admin/schedule',
  };
  const notif = await raiseAdminAlert('service', spec, {
    dedupeKey: todayKey,
    bell: true,
    refreshOnDedupe: true,
    ringOnRefresh: false,
    detail: `Open today: ${stuckVisits.length} stop(s). Unbilled completed (7d): ${unbilledVisits.length} stop(s) totaling $${unbilledDollars.toFixed(2)}.`,
    metadata: {
      stuck_visit_ids: stuckVisits.map((v) => String(v.id)),
      unbilled_visit_ids: unbilledVisits.map((v) => String(v.id)),
      unbilled_dollars: Math.round(unbilledDollars * 100) / 100,
    },
  });
  const supersededBells = notif && notif.id ? await closePriorCloseoutBells(conn, priorBellIds, now) : 0;
  logger.info(`[closeout-sweeper] stuck=${stuckVisits.length} unbilled=${unbilledVisits.length} techNotified=${techNotified} superseded=${supersededBells}`);
  return {
    skipped: false,
    stuckCount: stuckVisits.length,
    unbilledCount: unbilledVisits.length,
    unbilledDollars: Math.round(unbilledDollars * 100) / 100,
    techNotified,
    alerted: Boolean(notif && notif.id && !notif.suppressed),
  };
}

module.exports = {
  CLOSEOUT_DEDUPE_PREFIX,
  visitWindowEnd,
  isVisitWindowEnded,
  isUnbilledNonPrepayVisit,
  buildCloseoutWhy,
  runCloseoutSweep,
};
