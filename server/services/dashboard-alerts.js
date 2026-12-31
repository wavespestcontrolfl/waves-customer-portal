// Shared module for the operational alerts that surface on the
// dashboard banner AND in the admin notification bell.
//
// These are *state-of-the-world* alarms (not events): observations of
// the current database, recomputed on every read. We don't persist them
// to the `notifications` table because they auto-clear when their
// underlying condition clears (an overdue invoice gets paid → the alert
// disappears on the next render). Persisting them would create
// "phantom" notifications that linger after the condition resolves.
//
// Each alert returns a stable `id` like `live:ar_overdue_60` so the
// caller can detect them and skip the persistence-backed
// mark-as-read flow.

const db = require('../models/db');
const { excludeNeverAttemptedHoldDeferrals } = require('./collections/collection-hold');
const logger = require('./logger');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { parseETDateTime } = require('../utils/datetime-et');
// Who waits, what is not sent and why: open-work.js.
const { fullName, namesOf, oncePerPerson, overdueBills, draftBills, peopleWaiting } = require('./open-work');
const { scopeToProspects, OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { listAtRiskMrrAccounts, whereRecurringPlanCustomer } = require('./mrr-breakdown');
const { autopayActivePredicate } = require('./autopay-eligibility');
const { loadCloseoutStatuses, closeoutIssuesForVisit, factsFullyKnown } = require('./closeout-alerts');
const { executeDashboardTool } = require('./intelligence-bar/dashboard-tools');
const { runBoundedPool } = require('../utils/bounded-pool');

const ALERTS_QUERY_CONCURRENCY = 4;

// Closeout sweep bound — the day view checks at most this many completed
// visits (Waves runs one technician; a day is ~5-15).
const CLOSEOUT_SWEEP_CAP = 50;
// Last-known gap set for the current service date. dashboard-alerts-cron
// deletes state for an ABSENT alert and re-notifies when it reappears, so a
// transient lookup outage must not make closeout_gaps_today vanish: a visit
// whose read is unreadable (load failed / found:false / partial with no
// readable issue) keeps its last-known gap until a COMPLETE clean read.
let closeoutGapCarry = { date: null, issueCounts: new Map() };
function closeoutCarryFor(date) {
  if (closeoutGapCarry.date !== date) closeoutGapCarry = { date, issueCounts: new Map() };
  return closeoutGapCarry.issueCounts;
}
// Same-day persisted closeout alert (the cron GCs this row only on a genuine
// absence) — the shared, restart-proof floor a held snapshot stands on.
// Returns { row, error }: a failed read is NOT an absent row — callers hold a
// snapshot on error rather than letting the cron clear an unverified alert.
async function persistedCloseoutAlertForDay(today) {
  try {
    const row = await db('dashboard_alert_state')
      .where({ alert_id: 'closeout_gaps_today' })
      .first('current_count', 'last_label', 'last_seen_at');
    return { row: row && row.last_seen_at && etDateString(new Date(row.last_seen_at)) === today ? row : null, error: null };
  } catch (err) {
    return { row: null, error: err };
  }
}
function heldCloseoutAlert({ count, label }) {
  return {
    id: 'closeout_gaps_today',
    kind: 'action',
    severity: 'warn',
    count: Math.max(Number(count || 0), 1),
    // Deliberately NO members: a held snapshot knows a floor, not the set.
    label,
    href: `/admin/dispatch?tab=schedule&date=${etDateString()}`,
    heldThroughOutage: true,
  };
}


// Below this share of live recurring plan members on chargeable autopay, the
// coverage gap itself is a standing health item. Scoped to recurring plans so
// one-time customers do not depress autopay coverage.
const AUTOPAY_COVERAGE_TARGET_PCT = 50;

// Standing health / hygiene alerts separated from urgent today's-fires items
// in the dashboard alerts so permanent background counts (e.g. churn risk, autopay
// coverage, unit review, duplicate review) never bury overdue AR or waiting
// leads.
const STANDING_ALERT_IDS = new Set([
  'churn_at_risk',
  'autopay_coverage_low',
  'inventory_unit_review',
  'customer_duplicates_review',
]);

function applyAlertDefaults(alert) {
  return {
    kind: 'alert',
    tier: STANDING_ALERT_IDS.has(alert.id) ? 'standing' : 'urgent',
    ...alert,
  };
}

// Builder termite warranties: the pitch window for winning a new-construction
// home onto a Waves program opens ahead of the builder coverage lapsing and
// stays viable a while past it — the homeowner is uncovered, not committed
// elsewhere. Window sizes are pitch-timing judgment, not a contract term.
const BUILDER_WARRANTY_WINDOW_DAYS = 60;
const BUILDER_WARRANTY_GRACE_DAYS = 30;

// The ONE predicate for "builder warranty inside the pitch window" — the
// alert below and the /admin/leads?builder_warranty=expiring drill both
// apply this, so the bell count and the list the bell links to can never
// disagree about which leads qualify (codex P2: the generic /admin/leads
// link could page the qualifying rows out of view entirely). Column refs are
// table-qualified so the list route's lead_sources/technicians joins stay
// unambiguous. Status membership is POSITIVE (open statuses), not a
// forgot-one-status whereNotIn (codex P2: unresponsive/disqualified leads
// are closed everywhere else and must not nag here).
function whereBuilderWarrantyExpiring(qb) {
  const windowEnd = etDateString(addETDays(new Date(), BUILDER_WARRANTY_WINDOW_DAYS));
  const graceStart = etDateString(addETDays(new Date(), -BUILDER_WARRANTY_GRACE_DAYS));
  return qb
    .whereNull('leads.deleted_at')
    .whereNotNull('leads.builder_warranty_expires_on')
    .whereIn('leads.status', OPEN_LEAD_STATUSES)
    .where('leads.builder_warranty_expires_on', '>=', graceStart)
    .where('leads.builder_warranty_expires_on', '<=', windowEnd);
}

// Severity → bell-priority mapping. The existing notification_service
// metadata already carries `priority: urgent|high|normal|low` and the
// NotificationBell renders a colored dot based on it.
const SEVERITY_TO_PRIORITY = {
  critical: 'urgent',
  warn: 'high',
  info: 'normal',
};

// Sorted member ids for a queue-backed alert. Dismissals persist them next to
// dismissed_at_count (admin-notifications.js) so the bell re-shows the alert
// when a member NOT covered by the dismissal enters the queue — and, unlike a
// digest compare, stays hidden when the queue merely shrinks to a subset of
// what the admin already dismissed.
function queueMembers(ids) {
  return ids.map(String).sort();
}

// Internal/test leads (QA captures left in status='new') must not page an
// operator or nag as a data-quality gap. Mirrors excludeInternalLeads in
// routes/admin-dashboard.js — leads denormalize contact names, so the
// customers-side exclusion doesn't cover them. (Local copy, not an import:
// requiring the route module here would be circular.)
function excludeInternalLeads(qb) {
  if (INTERNAL_TEST_CUSTOMERS.length === 0) return qb;
  return qb.whereNotIn(
    db.raw("LOWER(COALESCE(first_name, '') || ' ' || COALESCE(last_name, ''))"),
    INTERNAL_TEST_CUSTOMERS,
  );
}

// Compute the current set of operational alerts. Each entry returns
// only when its count is > 0 — clean day = empty array.
//
// Shape (banner-friendly):
//   { id, kind: 'action'|'alert', severity: 'critical'|'warn', count, label, href, amount?, members? }
// `members` (queue alerts only) lists the sorted member ids so dismissals can
// re-show when a NEW member enters — while a queue that only shrank stays
// dismissed.
//
// The notification bell adapter (toNotifications below) reshapes these
// into notification-table-shaped objects with `id: 'live:<id>'`,
// `read_at: null`, `created_at: now`.
function oldestTimestamp(rows) {
  let oldest = null;
  let oldestMs = Infinity;
  for (const r of rows || []) {
    if (!r?.created_at) continue;
    const ms = new Date(r.created_at).getTime();
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldest = new Date(ms).toISOString();
    }
  }
  return oldest;
}

// Portal inbox open asks (owner 2026-11-28, Track 5): reuse portal-inbox.js's
// exported openChatScope / portalRequestScope so handled portal chats (marked Done)
// and staff-created source='admin' service requests are excluded, and both link
// straight to /admin/communications#tab=portal with an oldestCreatedAt SLA anchor.
async function collectPortalEscalationsAlert(alerts, failures) {
  const { openChatScope } = require('./portal-inbox');
  try {
    const pendingEsc = (await openChatScope(db('ai_escalations as e')).select('e.id', 'e.created_at')) || [];
    if (pendingEsc.length > 0) {
      alerts.push({
        id: 'ai_escalations_pending',
        kind: 'action',
        severity: 'warn',
        count: pendingEsc.length,
        label: `${pendingEsc.length} pending portal chat escalation${pendingEsc.length === 1 ? '' : 's'}`,
        href: '/admin/communications#tab=portal',
        oldestCreatedAt: oldestTimestamp(pendingEsc),
        members: queueMembers(pendingEsc.map((r) => r.id)),
      });
    }
  } catch (err) { failures.push({ id: 'ai_escalations_pending' }); logger.error(`[dashboard-alerts] ai_escalations_pending: ${err.message}`); }
}

async function collectServiceRequestsAlert(alerts, failures) {
  const { portalRequestScope } = require('./portal-inbox');
  try {
    const openReqs = (await portalRequestScope(db('service_requests as r')).select('r.id', 'r.created_at')) || [];
    if (openReqs.length > 0) {
      alerts.push({
        id: 'service_requests_new',
        kind: 'action',
        severity: 'warn',
        count: openReqs.length,
        label: `${openReqs.length} open customer service request${openReqs.length === 1 ? '' : 's'}`,
        href: '/admin/communications#tab=portal',
        oldestCreatedAt: oldestTimestamp(openReqs),
        members: queueMembers(openReqs.map((r) => r.id)),
      });
    }
  } catch (err) { failures.push({ id: 'service_requests_new' }); logger.error(`[dashboard-alerts] service_requests_new: ${err.message}`); }
}

// Creation-anchored member queues derive their SLA anchor from the oldest
// current member's created_at (so a continuously nonempty queue never inherits
// a stale first_seen_at from cleared rows). Window-entry, composite-key, and
// count-only alerts (e.g. estimates_expiring, closeout_gaps_today,
// payments_failed_today) use dashboard_alert_state.first_seen_at — the moment
// the condition entered the active queue.
const MEMBER_ANCHOR_SPEC = Object.freeze({
  leads_awaiting_contact: { table: 'leads', col: 'first_contact_at', fallbackCol: 'created_at' },
  estimate_drafts_unsent: { table: 'estimates', col: 'created_at' },
  specialty_unsent_drafts_4h: { table: 'estimates', col: 'created_at' },
  specialty_viewed_unaccepted_24h: { table: 'estimates', col: 'viewed_at' },
  stale_draft_invoices: { table: 'invoices', col: 'created_at' },
});

// Daily standing checks reset each Eastern calendar day; a persisted
// dashboard_alert_state.first_seen_at from yesterday ET belongs to yesterday's
// queue and must not make today's brand-new daily alert inherit a stale SLA.
const DAILY_STANDING_ALERT_IDS = new Set([
  'payments_failed_today',
  'calls_unmapped_today',
  'closeout_gaps_today',
]);

async function oldestMemberAnchor(spec, memberIds) {
  if (!spec || !Array.isArray(memberIds) || !memberIds.length) return null;
  try {
    const cols = spec.fallbackCol ? [spec.col, spec.fallbackCol] : [spec.col];
    const rows = (await db(spec.table).whereIn('id', memberIds).select(...cols)) || [];
    return oldestTimestamp(rows.map((r) => ({ created_at: r?.[spec.col] || (spec.fallbackCol ? r?.[spec.fallbackCol] : null) })));
  } catch {
    return null;
  }
}

function validFirstSeenIso(row, today) {
  if (!row?.alert_id || !row?.first_seen_at) return null;
  const ms = new Date(row.first_seen_at).getTime();
  if (!Number.isFinite(ms)) return null;
  const id = String(row.alert_id);
  if (DAILY_STANDING_ALERT_IDS.has(id) && etDateString(new Date(ms)) !== today) {
    // Daily bucket remained nonempty across Eastern midnight: anchor deterministically
    // at today's Eastern midnight so replicas and restarts agree on the same-day SLA
    // without changing dashboard_alert_state.first_seen_at used by bell dismissals.
    return { id, iso: parseETDateTime(`${today}T00:00:00`).toISOString() };
  }
  return { id, iso: new Date(ms).toISOString() };
}

async function attachStandingAnchors(alerts, today = etDateString()) {
  if (!alerts.length) return;
  const memberAnchored = alerts.filter((a) => !a.oldestCreatedAt && Array.isArray(a.members) && a.members.length && MEMBER_ANCHOR_SPEC[a.id]);
  if (memberAnchored.length) {
    await runBoundedPool(ALERTS_QUERY_CONCURRENCY, memberAnchored.map((a) => async () => {
      const ts = await oldestMemberAnchor(MEMBER_ANCHOR_SPEC[a.id], a.members);
      if (ts) a.oldestCreatedAt = ts;
    }));
  }
  const missing = alerts.filter((a) => !a.oldestCreatedAt);
  if (!missing.length) return;
  try {
    const rows = (await db('dashboard_alert_state').whereIn('alert_id', missing.map((a) => a.id)).select('alert_id', 'first_seen_at')) || [];
    const byId = new Map();
    for (const r of rows) {
      const parsed = validFirstSeenIso(r, today);
      if (parsed) byId.set(parsed.id, parsed.iso);
    }
    for (const a of missing) {
      const iso = byId.get(String(a.id));
      if (iso) a.oldestCreatedAt = iso;
    }
  } catch (err) {
    logger.warn(`[dashboard-alerts] standing anchor lookup failed: ${err.message}`);
  }
}

// Generators that threw. Each one fail-softs, so `alerts` silently lacks that queue; needs-me reads this.
// `id` names the generator. A generator that emits alerts under other ids lists
// them in `alertIds`: dashboard-alerts-cron.js keeps those ids' state rows, so a
// failed read never looks like a cleared alert.
const plural = (n, s = 's') => (n === 1 ? '' : s);

async function collectOverdue60Alert(alerts, failures) {
  // 1. Invoices 60+ days overdue: the aging card's own read, so this row is
  //    always the sum of its 61-90 and over-90 buckets.
  try {
    const balances = await executeDashboardTool('get_outstanding_balances', { list_all: true });
    if (balances.error) throw new Error(balances.error);
    const count = balances.over_60_count;
    if (count > 0) {
      const { running, names } = await overdueBills((balances.top_balances || []).filter((bill) => bill.days_past_due > 60));
      alerts.push({
        id: 'ar_overdue_60',
        severity: 'critical',
        count,
        amount: balances.over_60_amount,
        label: `${count} invoice${count === 1 ? '' : 's'} 60+ days overdue, ${running} with reminders running`,
        detail: namesOf(names),
        href: '/admin/invoices',
      });
    }
  } catch (err) { failures.push({ id: 'ar_overdue_60' }); logger.error(`[dashboard-alerts] ar_overdue_60: ${err.message}`); }
}

async function collectFailedPaymentsAlert(alerts, failures, { today }) {
  // 2. Failed payments today. Operator should see these every login.
  try {
    // B10: dues deferred under a dispute hold were never attempted — not failures.
    const failed = await excludeNeverAttemptedHoldDeferrals(db('payments')
      .where({ status: 'failed' })
      .whereNull('superseded_by_payment_id')
      .where('payment_date', today))
      .count('* as count').first();
    const count = parseInt(failed?.count || 0);
    if (count > 0) {
      alerts.push({
        id: 'payments_failed_today',
        severity: 'critical',
        count,
        label: `${count} failed payment${count === 1 ? '' : 's'} today`,
        href: '/admin/invoices',
      });
    }
  } catch (err) { failures.push({ id: 'payments_failed_today' }); logger.error(`[dashboard-alerts] payments_failed_today: ${err.message}`); }
}

async function collectUnmappedCallsAlert(alerts, failures) {
  // 3. Inbound calls today on numbers we haven't catalogued in
  //    lead_sources. A non-zero count means real customers are dialing
  //    a Twilio number that won't show up attributed in any panel —
  //    fix by adding a row to lead_sources.
  try {
    const unmapped = await db('call_log as c')
      .leftJoin('lead_sources as s', 'c.to_phone', 's.twilio_phone_number')
      .where('c.direction', 'inbound')
      // The voice-agent sandbox number is deliberately uncatalogued.
      .modify((qb) => require('./voice-agent/relay-protocol').whereNotSandboxCall(qb, 'c.source'))
      // ET midnight as an instant: a bare date compares at UTC midnight and counts last evening's calls.
      .where('c.created_at', '>=', parseETDateTime(`${etDateString()}T00:00`))
      .whereNull('s.id')
      .whereNotNull('c.to_phone').distinct('c.to_phone');
    const count = unmapped?.length || 0;
    if (count > 0) {
      alerts.push({
        id: 'calls_unmapped_today',
        severity: 'critical',
        count,
        members: queueMembers(unmapped.map((r) => r.to_phone)),
        label: `${count} unmapped phone number${count === 1 ? '' : 's'} rang today`,
        href: '/admin/communications#tab=calls',
      });
    }
  } catch (err) { failures.push({ id: 'calls_unmapped_today' }); logger.error(`[dashboard-alerts] calls_unmapped_today: ${err.message}`); }
}

async function loadCardExpiryExemptions(horizon) {
  const coveredIds = [];
  const partiallyCoveredIds = [];
  const chargeMethodIds = [];
  try {
    const { getCardExpiryExemptions } = require('./annual-prepay-renewals');
    const exemptions = await getCardExpiryExemptions(horizon);
    coveredIds.push(...exemptions.customerIds);
    for (const [customerId, methodIds] of exemptions.chargeMethodIdsByCustomer) {
      if (!(methodIds instanceof Set)) continue; // unresolved → every card warns
      partiallyCoveredIds.push(customerId);
      chargeMethodIds.push(...methodIds);
    }
  } catch (coverErr) {
    // Fail toward the warning: an over-flagged card is noise, not money.
    logger.warn(`[dashboard-alerts] cards_expiring_7d: prepay exemption lookup failed, not excluding: ${coverErr.message}`);
  }
  return { coveredIds, partiallyCoveredIds, chargeMethodIds };
}

// Auto Pay cards that expire within `days`: the unrun query (wrapped, or awaiting this would run it). Shared by the
// count below and the bells of attention-bell-kinds.js, which also ask for the ones already expired (`expiredToo`).
async function expiringCardsQuery(days, { expiredToo = false } = {}) {
  const horizon = etDateString(addETDays(new Date(), days));
  const { coveredIds, partiallyCoveredIds, chargeMethodIds } = await loadCardExpiryExemptions(horizon);
  let expiringQuery = db('payment_methods')
    .join('customers', 'customers.id', 'payment_methods.customer_id')
    .where('customers.active', true)
    .whereNull('customers.deleted_at')
    .where('customers.autopay_enabled', true)
    .where('payment_methods.autopay_enabled', true);
  if (coveredIds.length) expiringQuery = expiringQuery.whereNotIn('customers.id', coveredIds);
  if (partiallyCoveredIds.length) {
    expiringQuery = expiringQuery.where(function partiallyCoveredOnlyChargedMethods() {
      this.whereNotIn('customers.id', partiallyCoveredIds);
      if (chargeMethodIds.length) this.orWhereIn('payment_methods.id', chargeMethodIds);
    });
  }
  const query = expiringQuery
    .whereRaw(
      "(make_date(payment_methods.exp_year::int, payment_methods.exp_month::int, 1) + INTERVAL '1 month - 1 day')::date "
        + `BETWEEN ${expiredToo ? "'-infinity'::date" : "(NOW() AT TIME ZONE 'America/New_York')::date"} `
        + "AND ((NOW() AT TIME ZONE 'America/New_York')::date + (? * INTERVAL '1 day'))",
      [days],
    );
  return { query };
}

async function collectCardsExpiringAlert(alerts, failures) {
  // 4. Cards expiring in next 7 days. Tighter than billing-health's
  //    60-day window — this is "act this week or autopay breaks."
  //
  //    Cards expire at the END of the printed month (e.g. exp 04/2026
  //    is valid through 2026-04-30). The previous query compared
  //    make_date(year, month, 1) which is the START of the month, so a
  //    card expiring May 31 was incorrectly flagged on April 24 as
  //    "expiring in 7 days." Now we compute the last-day-of-expiry-month
  //    and bound it to a forward window so already-expired cards
  //    (which belong in a different alert) don't pile in either.
  //
  //    Prepay-covered customers are EXCLUDED (getCardExpiryExemptions,
  //    shared with the Monday warning job and the daily payment-expiry
  //    workflow): coverage still active at the end of the window means no
  //    card charge inside it, so their expiring card is not an "autopay
  //    breaks this week" — it matters at renewal, which the renewal notices
  //    own. A term ending INSIDE the window is not covered at the horizon and
  //    stays flagged; so does a covered customer with a still-collectible
  //    pre-term retry (the retry charges through the current card).
  //    PER METHOD (#3533 follow-up): a covered customer with a charge
  //    coming counts ONLY the card(s) that charge will use — an estimate
  //    hold's frozen card, not the Auto Pay card it leaves untouched. A
  //    charge whose method could not be resolved counts every card.
  try {
    const { query } = await expiringCardsQuery(7);
    // No inner catch: a failed expiry query must reach the outer catch and
    // land in `failures`, never read as an empty queue.
    const expiring = await query.count('* as count').first();
    const count = parseInt(expiring?.count || 0);
    if (count > 0) {
      alerts.push({
        id: 'cards_expiring_7d',
        severity: 'warn',
        count,
        label: `${count} card${count === 1 ? '' : 's'} expiring in 7 days`,
        href: '/admin/customers',
      });
    }
  } catch (err) { failures.push({ id: 'cards_expiring_7d' }); logger.error(`[dashboard-alerts] cards_expiring_7d: ${err.message}`); }
}

async function collectUnitReviewAlert(alerts, failures) {
  // 5. Inventory unit cleanup. Bad/missing/ambiguous units undermine
  // forecast, readiness, closeout deduction, restock receiving, and costing.
  try {
    // The SHARED queue predicate from inventory-unit-review.js — same
    // filter as the review route and the sweep digest, so this alert count
    // always matches what the page shows (r15).
    const { applyUnitReviewQueueFilter } = require('./inventory-unit-review');
    const unitReview = await applyUnitReviewQueueFilter(db('products_catalog'))
      .count('* as count')
      .first();
    const count = parseInt(unitReview?.count || 0);
    if (count > 0) {
      alerts.push({
        id: 'inventory_unit_review',
        severity: 'warn',
        count,
        label: `${count} inventory product${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} unit review`,
        href: '/admin/inventory?tab=unit-review',
      });
    }
  } catch (err) { failures.push({ id: 'inventory_unit_review' }); logger.error(`[dashboard-alerts] inventory_unit_review: ${err.message}`); }
}

async function collectChurnRiskAlert(alerts, failures) {
  // 6. Customers at churn risk per the latest health-score snapshot.
  //    Pulls only the most-recent score per customer so a stale
  //    'critical' score from months ago doesn't keep firing forever.
  try {
    // scored_at is the freshness marker (current rows are updated in place,
    // created_at never moves); 'high' covers the v3 scorer's vocabulary on
    // the same row.
    const { CUSTOMER_STAGES } = require('./customer-stages');
    const stageList = CUSTOMER_STAGES.map((s) => `'${s}'`).join(', ');
    const atRisk = await db.raw(
      `SELECT COUNT(*) AS c
       FROM (
         SELECT DISTINCT ON (customer_id) customer_id, churn_risk
         FROM customer_health_scores
         ORDER BY customer_id, scored_at DESC NULLS LAST, created_at DESC
       ) latest
       JOIN customers c ON c.id = latest.customer_id
       WHERE c.active = true
         AND c.deleted_at IS NULL
         AND c.pipeline_stage IN (${stageList})
         AND latest.churn_risk IN ('at_risk', 'critical', 'high')`,
    );
    const count = parseInt(atRisk?.rows?.[0]?.c || 0);
    if (count > 0) {
      alerts.push({
        id: 'churn_at_risk',
        severity: 'warn',
        count,
        label: `${count} customer${count === 1 ? '' : 's'} at churn risk`,
        href: '/admin/customers?healthRisk=at_risk',
      });
    }
  } catch (err) { failures.push({ id: 'churn_at_risk' }); logger.error(`[dashboard-alerts] churn_at_risk: ${err.message}`); }
}

async function collectStaleDraftInvoicesAlert(alerts, failures) {
  // 6b. Billable draft invoices unsent for 3+ days (owner ruling
  //     2026-08-24, after a 7-week-old unsent completion draft was caught
  //     by hand). Drafts are invisible to dunning, the follow-up
  //     sequences, and the unpaid list — nothing chases the money until a
  //     human notices. This is the feed the dashboard ACTUALLY reads
  //     (Codex PR round 2: the command-center root endpoint has no UI
  //     caller), so the predicate lives here too. Statement-accrued
  //     NET-terms drafts (payer_statement_id) stay unsent BY DESIGN.
  try {
    const staleDraftCutoff = new Date(Date.now() - 3 * 86400000);
    const staleDraftRows = await db('invoices as i')
      .leftJoin('scheduled_services as ss', 'i.scheduled_service_id', 'ss.id')
      .leftJoin('estimates as e', 'ss.source_estimate_id', 'e.id')
      .whereNull('i.archived_at')
      .where('i.status', 'draft')
      .whereNull('i.sent_at')
      .whereNull('i.sms_sent_at')
      .whereNull('i.payer_statement_id')
      // Card-lane ANCHOR invoices are deliberately draft/unsent until
      // their visit completes — keyed to the PERSISTED lane marker
      // (estimate_data.recurringCardLaneAccepted, stamped at accept), not
      // visit status alone: an ordinary payable acceptance invoice
      // attached to a future visit must still surface when it was never
      // sent (Codex PR r5 P2 → r11 P2).
      .where(function anchorHoldExcluded() {
        this.whereNull('i.scheduled_service_id')
          .orWhere('ss.status', 'completed')
          .orWhereRaw("COALESCE(e.estimate_data::jsonb->>'recurringCardLaneAccepted', 'false') <> 'true'");
      })
      .where('i.total', '>', 0)
      .where('i.created_at', '<', staleDraftCutoff)
      .orderBy('i.created_at', 'asc')
      .select('i.id', 'i.invoice_number');
    const staleDraftCount = staleDraftRows.length;
    if (staleDraftCount > 0) {
      // The link must land the operator ON the offending row (Codex PR r4
      // P2): the invoices page reads ?invoice=<id> but has no status
      // filter, so an old draft would otherwise stay buried past page
      // one. It opens the oldest; `detail` names them all, with why each waits.
      alerts.push({
        id: 'stale_draft_invoices',
        // Collection WORK, not a passive observation — actions rank ahead
        // of same-severity alerts in the inbox (Codex PR r8 P2).
        kind: 'action',
        severity: 'warn',
        count: staleDraftCount,
        // Sorted membership so a dismissal re-surfaces when the QUEUE
        // changes even at the same count (Codex PR r5 P2).
        members: queueMembers(staleDraftRows.map((r) => r.id)),
        label: `${staleDraftCount} draft invoice${staleDraftCount === 1 ? '' : 's'} not sent for 3 days`,
        detail: namesOf(await draftBills(staleDraftRows.map((r) => r.id))),
        href: `/admin/invoices?invoice=${encodeURIComponent(staleDraftRows[0].id)}`,
      });
    }
  } catch (err) { failures.push({ id: 'stale_draft_invoices' }); logger.error(`[dashboard-alerts] stale_draft_invoices: ${err.message}`); }
}

function summarizeCloseoutStatuses(completedToday, statuses, carry, sweepTruncated) {
  const gapIds = [];
  const gapIdentities = []; // `visitId:issueType` — new work on a listed visit must re-surface
  const unreadableIds = [];
  let issueCount = 0;
  for (const row of completedToday) {
    const status = statuses.get(row.id);
    // Unreadable = one of the five MAPPED facts is unknown. Probes
    // outside them (billing, follow-up, license context) failing must
    // not hold the alert floor forever (pre-push r14 P1).
    const unreadable = !factsFullyKnown(status);
    const issues = closeoutIssuesForVisit(status);
    if (unreadable) {
      unreadableIds.push(row.id);
      const prev = carry.get(row.id) || { count: 0, identities: [] };
      const merged = [...new Set([...prev.identities, ...issues.map((i) => `${row.id}:${i.identity || i.type}`)])];
      if (merged.length) {
        carry.set(row.id, { count: merged.length, identities: merged });
        gapIds.push(row.id); issueCount += merged.length; gapIdentities.push(...merged);
      }
    } else if (issues.length) {
      const identities = issues.map((i) => `${row.id}:${i.identity || i.type}`);
      gapIds.push(row.id); issueCount += issues.length; gapIdentities.push(...identities);
      carry.set(row.id, { count: issues.length, identities });
    } else {
      carry.delete(row.id); // complete clean read → genuinely resolved
    }
  }
  if (sweepTruncated) {
    const window = new Set(completedToday.map((r) => r.id));
    for (const [id, entry] of carry) {
      if (!window.has(id)) { gapIds.push(id); issueCount += entry.identities.length; gapIdentities.push(...entry.identities); }
    }
  }
  return { gapIds, gapIdentities, unreadableIds, issueCount };
}

async function emitCloseoutGapAlert(alerts, today, carry, summary, sweepTruncated) {
  const { gapIds, gapIdentities, unreadableIds, issueCount } = summary;
  const persisted = (unreadableIds.length || sweepTruncated)
    ? await persistedCloseoutAlertForDay(today) : { row: null, error: null };
  const held = persisted.row;
  if (held || (persisted.error && (gapIds.length || carry.size))) {
    const count = Math.max(gapIds.length, Number(held?.current_count || 0), 1);
    const heldLabel = held?.last_label || `${count} completed visit(s) today not closed out — closeout lookup temporarily unavailable`;
    alerts.push(heldCloseoutAlert({
      count,
      label: gapIds.length
        ? `${count} completed visit${plural(count)} today not closed out (closeout lookup partially unavailable)`
        : heldLabel,
    }));
    return;
  }
  if (!gapIds.length) return;
  alerts.push({
    id: 'closeout_gaps_today',
    kind: 'action',
    severity: 'warn',
    count: gapIds.length,
    members: queueMembers(gapIdentities),
    label: `${gapIds.length} completed visit${plural(gapIds.length)} today not closed out (${issueCount} open item${plural(issueCount)})`,
    href: `/admin/dispatch?tab=schedule&date=${today}`,
  });
}

async function emitCloseoutSweepOverflowAlert(alerts, today) {
  const totalRow = await db('scheduled_services')
    .where({ scheduled_date: today, status: 'completed' })
    .count('* as n').first().catch(() => null);
  const total = totalRow ? Number(totalRow.n || 0) : null;
  const unchecked = total != null && total > CLOSEOUT_SWEEP_CAP ? total - CLOSEOUT_SWEEP_CAP : null;
  alerts.push({
    id: 'closeout_sweep_incomplete',
    kind: 'alert',
    severity: 'warn',
    count: unchecked ?? 1,
    label: unchecked != null
      ? `Closeout sweep checked only the first ${CLOSEOUT_SWEEP_CAP} completed visits today — ${unchecked} unchecked`
      : `Closeout sweep checked only the first ${CLOSEOUT_SWEEP_CAP} completed visits today — an unknown number unchecked`,
    href: `/admin/dispatch?tab=schedule&date=${today}`,
  });
}

async function holdCloseoutAlertOnFailure(alerts, today) {
  try {
    if (alerts.some((a) => a.id === 'closeout_gaps_today')) return;
    const { row: held } = await persistedCloseoutAlertForDay(today);
    const carried = closeoutCarryFor(today).size;
    if (!held && !carried) return;
    alerts.push(heldCloseoutAlert({
      count: Math.max(Number(held?.current_count || 0), carried),
      label: held?.last_label || `${Math.max(carried, 1)} completed visit(s) today not closed out — closeout check temporarily unavailable`,
    }));
  } catch (holdErr) { logger.error(`[dashboard-alerts] closeout_gaps_today hold: ${holdErr.message}`); }
}

async function collectCloseoutGapsAlert(alerts, failures, { today, fresh }) {
  // 6c. Completed visits TODAY that are not closed out — report, material
  //     log, photos, report delivery, or a completion that never committed —
  //     via the canonical closeout-status service (#3647) and the shared
  //     fact→issue mapping (closeout-alerts.js). This is the feed the
  //     dashboard and bell ACTUALLY read (the command-center root has no UI
  //     caller). `unknown` facts (lookup outages) and legitimate not_required
  //     rules never count as gaps; per-visit statuses are memoised 90s.
  try {
    const completedRows = (await db('scheduled_services')
      .where({ scheduled_date: today, status: 'completed' })
      .orderBy('window_start', 'asc')
      .limit(CLOSEOUT_SWEEP_CAP + 1)
      .select('id')) || [];
    const sweepTruncated = completedRows.length > CLOSEOUT_SWEEP_CAP;
    const completedToday = sweepTruncated ? completedRows.slice(0, CLOSEOUT_SWEEP_CAP) : completedRows;
    if (sweepTruncated) await emitCloseoutSweepOverflowAlert(alerts, today);
    const carry = closeoutCarryFor(today);
    if (!sweepTruncated) {
      const current = new Set(completedToday.map((r) => r.id));
      [...carry.keys()].filter((id) => !current.has(id)).forEach((id) => carry.delete(id));
    }
    if (!completedToday.length) return;
    // fresh (dismissals / the cron writing durable state) bypasses the
    // 90s per-visit memo — a write-sensitive snapshot must not persist a
    // stale count or membership (pre-push r20 P1).
    const statuses = await loadCloseoutStatuses(completedToday.map((r) => r.id), { fresh });
    const summary = summarizeCloseoutStatuses(completedToday, statuses, carry, sweepTruncated);
    await emitCloseoutGapAlert(alerts, today, carry, summary, sweepTruncated);
  } catch (err) {
    failures.push({ id: 'closeout_gaps_today', alertIds: ['closeout_gaps_today', 'closeout_sweep_incomplete'] });
    logger.error(`[dashboard-alerts] closeout_gaps_today: ${err.message}`);
    await holdCloseoutAlertOnFailure(alerts, today);
  }
}

function pushPersistedForecastAlert(alerts, forecast) {
  if (!forecast) return;
  const counts = forecast.metadata?.statusCounts || {};
  const count = ['short', 'warning', 'unit_mismatch', 'not_tracked'].reduce((s, k) => s + Number(counts[k] || 0), 0) || 1;
  alerts.push({
    id: 'admin_waveguard_inventory_forecast',
    severity: forecast.severity === 'high' || forecast.severity === 'critical' ? 'critical' : 'warn',
    count,
    label: forecast.title || `${count} WaveGuard inventory forecast warning${plural(count)}`,
    href: forecast.href || '/admin/inventory?tab=forecast',
  });
}

function pushPersistedLawnSweepAlert(alerts, lawnSweep) {
  if (!lawnSweep) return;
  const count = Number(lawnSweep.metadata?.violationCount || 0) || 1;
  alerts.push({
    id: 'admin_lawn_pricing_invariant_sweep',
    members: ['lawn-prices'],
    severity: lawnSweep.severity === 'critical' ? 'critical' : 'warn',
    count,
    label: lawnSweep.title || `${count} lawn pricing invariant violation${plural(count)}`,
    href: lawnSweep.href || '/admin/pricing-logic',
  });
}

async function collectPersistedAdminAlerts(alerts, failures) {
  // 7. Persisted admin command-center alerts. These are event-backed
  // operating alerts created by inventory and pricing workflows.
  try {
    if (!(await db.schema.hasTable('admin_alerts'))) return;
    const forecast = await db('admin_alerts')
      .where({ status: 'open', type: 'waveguard_inventory_forecast' })
      .orderBy('last_seen_at', 'desc')
      .first('severity', 'title', 'href', 'metadata');
    pushPersistedForecastAlert(alerts, forecast);
    const lawnSweep = await db('admin_alerts')
      .where({ status: 'open', type: 'lawn_pricing_invariant_sweep' })
      .orderBy('last_seen_at', 'desc')
      .first('severity', 'title', 'href', 'metadata');
    pushPersistedLawnSweepAlert(alerts, lawnSweep);
  } catch (err) {
    failures.push({ id: 'persisted_admin_alerts', alertIds: ['admin_waveguard_inventory_forecast', 'admin_lawn_pricing_invariant_sweep'] });
    logger.error(`[dashboard-alerts] persisted_admin_alerts: ${err.message}`);
  }
}

// ——— Action Inbox generators (kind: 'action') — "do this now" items, as
// opposed to the watch-state alarms above. Same fail-soft contract: each
// generator is independently try/caught so one bad query can't blank the rest.

// 8. People waiting on us, in three counts. They share one run because a person is in the first count that holds them,
//    once: no answer yet, then an estimate written and not sent, then a quiet caller. Who waits: open-work.js.
async function collectPeopleAlerts(alerts, failures) {
  const queues = [];
  for (const [id, load, alertOf] of [
    ['leads_awaiting_contact', waitingRows, leadsAwaitingContactAlert], ['estimate_drafts_unsent', unsentEstimateDrafts, estimateDraftsUnsentAlert],
    ['quiet_callers', quietCallerRows, quietCallersAlert],
  ]) {
    try { queues.push({ id, alertOf, rows: await load() }); } catch (err) {
      failures.push({ id });
      logger.error(`[dashboard-alerts] ${id}: ${err.message}`);
    }
  }
  // The waiting queue is first even when it is empty or could not be read.
  const waitingFirst = queues[0]?.id === 'leads_awaiting_contact' ? queues : [{ rows: [] }, ...queues];
  oncePerPerson(waitingFirst.map(({ rows }) => rows)).forEach((rows, i) => {
    if (rows.length) alerts.push({ id: waitingFirst[i].id, kind: 'action', ...waitingFirst[i].alertOf(rows) });
  });
}

const waitingRows = async () => (await peopleWaiting()).flatMap((person) => person.leads.map((lead) => ({ ...lead, person })));

function leadsAwaitingContactAlert(rows) {
  const waiting = [...new Map(rows.map((row) => [row.who, row.person])).values()];
  const count = waiting.length;
  return {
    severity: 'critical',
    count,
    // Queue membership, not just size: a dismissal stores this so a NEW
    // lead re-surfaces the alert even at an unchanged (or lower) count,
    // instead of hiding behind the count-only dismissal. Members stay per
    // LEAD: a waiting person who asks again is new work.
    members: queueMembers(rows.map((lead) => lead.id)),
    label: `${count} ${count === 1 ? 'person' : 'people'} waiting for a first answer`,
    detail: namesOf(waiting),
    href: count === 1 ? `/admin/pipeline?tab=leads&lead=${encodeURIComponent(waiting[0].leads.at(-1).id)}` : '/admin/pipeline?tab=dashboard',
  };
}

async function collectEstimatesExpiringAlert(alerts, failures) {
  // 9. Sent estimates expiring within 3 days — call before the quote dies.
  //    Same exclusions as /sales-capture (archived + internal-test rows out);
  //    value uses the same annualized monthly + one-time formula so the
  //    at-stake dollars match the Sales Capture card's math.
  try {
    const expiringQuery = db('estimates as e')
      .leftJoin('customers as c', 'e.customer_id', 'c.id')
      .whereNull('e.archived_at')
      .whereIn('e.status', ['sent', 'viewed'])
      .whereRaw("e.expires_at >= NOW() AND e.expires_at <= NOW() + INTERVAL '3 days'")
      .whereRaw(`NOT ${require('./customer-stages').quoteCustomerLeftSql('e')}`)
      // Self-serve quotes (plan_restart, plan_start, the report card's
      // service_report_cta) publish 'sent' with NOTHING delivered and carry a
      // zero-follow-up contract (C4, codex GH #3671 r28 P1) — prompting
      // staff to call before one expires is exactly the follow-up it
      // forbids. Excluded unless an operator really delivered it
      // (deliveryState.firstDeliveredAt, the admin send path's witness);
      // NULL-aware so legacy source-NULL rows stay in.
      .where(require('./self-serve-estimates').whereNotUndeliveredSelfServe('e'));
    if (INTERNAL_TEST_CUSTOMERS.length) {
      expiringQuery
        .whereNotIn(db.raw("LOWER(COALESCE(e.customer_name, ''))"), INTERNAL_TEST_CUSTOMERS)
        .whereNotIn(
          db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
          INTERNAL_TEST_CUSTOMERS,
        );
    }
    // Per-row select (not a SQL aggregate) so the alert can carry the member
    // estimate ids for membership-aware dismissal; the amount formula is the
    // same annualized expression, summed in JS. The 3-day window keeps this
    // to a handful of rows.
    const expiringRows = (await expiringQuery
      .select(
        'e.id',
        db.raw('(COALESCE(e.monthly_total, 0) * 12 + COALESCE(e.onetime_total, 0)) as at_stake'),
      )) || [];
    const count = expiringRows.length;
    if (count > 0) {
      alerts.push({
        id: 'estimates_expiring',
        kind: 'action',
        severity: 'warn',
        count,
        amount: expiringRows.reduce((s, r) => s + parseFloat(r.at_stake || 0), 0),
        members: queueMembers(expiringRows.map((r) => r.id)),
        label: `${count} open estimate${count === 1 ? '' : 's'} expiring within 3 days`,
        href: '/admin/estimates',
      });
    }
  } catch (err) { failures.push({ id: 'estimates_expiring' }); logger.error(`[dashboard-alerts] estimates_expiring: ${err.message}`); }
}

// Quotes that are written and not sent (also the list between stops, services/between-stops.js):
// { id, first_name, last_name, phone, email, customer_id }.
async function unsentEstimateDrafts() {
  const draftQuery = db('estimates as d')
    .leftJoin('customers as c', 'd.customer_id', 'c.id')
    .whereNull('d.archived_at')
    .where('d.status', 'draft')
    .where('d.source', 'estimator_engine')
    .whereRaw('(d.expires_at IS NULL OR d.expires_at > NOW())')
    .whereRaw(`NOT ${require('./customer-stages').quoteCustomerLeftSql('d')}`);
  if (INTERNAL_TEST_CUSTOMERS.length) {
    draftQuery
      .whereNotIn(db.raw("LOWER(COALESCE(d.customer_name, ''))"), INTERNAL_TEST_CUSTOMERS)
      .whereNotIn(
        db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
        INTERNAL_TEST_CUSTOMERS,
      );
  }
  // Soonest deadline first (NULLs sort last in ASC): the link opens the
  // draft that expires next.
  const draftRows = (await draftQuery
    .orderBy('d.expires_at', 'asc')
    .select('d.id', 'd.customer_name as first_name', 'd.customer_phone as phone', 'd.customer_email as email', 'd.customer_id')) || [];
  const { loadStaleDraftsBucket } = require('./lead-followup-queue');
  const waiting = withoutInternalTests(await loadStaleDraftsBucket(db, new Date()));
  const rows = [...draftRows, ...waiting.map((r) => ({ id: r.estimateId, first_name: r.firstName, last_name: r.lastName, phone: r.phone, email: r.email, customer_id: r.customerId }))];
  return [...new Map(rows.map((row) => [row.id, row]).reverse()).values()].reverse();
}
const unsentEstimateDraftIds = async () => (await unsentEstimateDrafts()).map((row) => row.id);

// 9b. Estimator drafts waiting to be sent (owner 2026-10-26, "B"). The
//     estimator engine drafts quotes from calls and texts, but its admin
//     alerts (category 'lead') are silenced by GATE_ADMIN_BELL_POLICY, so
//     since August nothing but the Estimates page showed them. Owner ruling
//     2026-09-30: unsent drafts are an Action Inbox count, not a bell.
//     Only drafts that can still be sent count: not archived, not past
//     expires_at (the engine stamps 7 days). Drafts from other sources
//     count when an open lead has waited on one for a day (owner 2026-12-22,
//     replacing the Quotes Follow-Up tab); the rest are mostly months-old
//     intake shells (lead_webhook, quote_wizard) that would bury the count.
function estimateDraftsUnsentAlert(people) {
  const count = people.length;
  return {
    severity: 'warn',
    count,
    members: queueMembers(people.map((row) => row.id)),
    label: `${count} estimate draft${count === 1 ? '' : 's'} waiting to be sent`,
    detail: namesOf(people.map((row) => ({ name: fullName(row) || row.phone, next: 'check the estimate and send it' }))),
    href: count === 1
      ? `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(people[0].id)}`
      : '/admin/estimates?filter=drafts',
  };
}

const withoutInternalTests = (rows) => rows.filter((r) => !INTERNAL_TEST_CUSTOMERS.includes(r.name.toLowerCase()));

// 9c. Callers from the last 2 to 14 days with no quote and no visit (owner
//     2026-12-22: a count here, in place of the Quotes Follow-Up tab). More
//     than one opens the Leads list.
async function quietCallerRows() {
  const { loadQuietCallersBucket } = require('./lead-followup-queue');
  return withoutInternalTests(await loadQuietCallersBucket(db, new Date()))
    .map((r) => ({ id: r.leadId, first_name: r.firstName, last_name: r.lastName, phone: r.phone, email: r.email, customer_id: r.customerId }));
}

function quietCallersAlert(people) {
  const count = people.length;
  return {
    severity: 'warn',
    count,
    members: queueMembers(people.map((row) => row.id)),
    label: `${count} quiet caller${count === 1 ? '' : 's'} with no quote yet`,
    detail: namesOf(people.map((row) => ({ name: fullName(row) || row.phone, next: 'write an estimate or call' }))),
    href: count === 1
      ? `/admin/pipeline?tab=leads&lead=${encodeURIComponent(people[0].id)}`
      : '/admin/pipeline?tab=leads',
  };
}

async function collectAtRiskMrrAlert(alerts, failures) {
  // 10. MRR the next billing run can't count on (service-paused, autopay-paused,
  //     overdue, or prepay payment-pending). Reuses the SAME shared breakdown
  //     the MRR hero tile splits on (services/mrr-breakdown.js), so this item
  //     and the tile can never disagree about what "at risk" means.
  try {
    // The account LIST variant of the same shared definition (identical
    // population + causes by construction), so the alert can carry member
    // customer ids for membership-aware dismissal.
    const atRiskAccounts = await listAtRiskMrrAccounts();
    const atRisk = atRiskAccounts.reduce((s, a) => s + a.monthlyRate, 0);
    const atRiskCount = atRiskAccounts.length;
    if (atRisk > 0) {
      alerts.push({
        id: 'at_risk_mrr',
        kind: 'action',
        severity: 'warn',
        count: atRiskCount,
        amount: atRisk,
        members: queueMembers(atRiskAccounts.map((a) => a.id)),
        label: `${atRiskCount} recurring account${atRiskCount === 1 ? '' : 's'} with MRR at risk`,
        href: '/admin/billing-recovery?tab=at-risk',
      });
    }
  } catch (err) { failures.push({ id: 'at_risk_mrr' }); logger.error(`[dashboard-alerts] at_risk_mrr: ${err.message}`); }
}

async function collectAutopayCoverageLowAlert(alerts, failures) {
  // 11. Autopay coverage below target — measured on live recurring-plan
  //     members (excluding one-time customers) using the exact same
  //     whereRecurringPlanCustomer + autopayActivePredicate definitions as
  //     computeRecurringPlans and the Cash Autopay Coverage tile.
  try {
    const recurringBase = (qb) => whereRecurringPlanCustomer(qb, db, 'c');
    const baseRow = await recurringBase(db('customers as c')).count({ c: '*' }).first();
    const base = parseInt(baseRow?.c || 0);
    if (base > 0) {
      const { sql: autopaySql, binding: autopayBinding } = autopayActivePredicate();
      const coveredRow = await recurringBase(db('customers as c'))
        .whereRaw(autopaySql, [autopayBinding])
        .count({ c: '*' })
        .first();
      const covered = parseInt(coveredRow?.c || 0);
      // Threshold on the raw ratio — rounding first would let 49.5-49.9%
      // round up to the 50% target and silently skip the alert. Display uses
      // the tile's one-decimal form (admin-dashboard autopayPct) so the two
      // surfaces always show the same number.
      const pct = (covered / base) * 100;
      if (pct < AUTOPAY_COVERAGE_TARGET_PCT) {
        // Recurring base includes annual prepaid members as well as monthly
        // accounts without autopay — label accurately instead of calling
        // prepaid accounts "billed manually".
        const uncovered = base - covered;
        alerts.push({
          id: 'autopay_coverage_low',
          kind: 'action',
          severity: 'warn',
          count: uncovered,
          label: `Autopay covers ${Math.round(pct * 10) / 10}% of recurring plans — ${uncovered} without chargeable autopay`,
          href: '/admin/customers',
        });
      }
    }
  } catch (err) { failures.push({ id: 'autopay_coverage_low' }); logger.error(`[dashboard-alerts] autopay_coverage_low: ${err.message}`); }
}

async function collectLeadsUnattributedAlert(alerts, failures) {
  // 12. Data quality: this week's leads with no lead_source — they render as
  //     'Unknown' in every attribution panel and silently corrupt LTV:CAC.
  //     Complements calls_unmapped_today (which catches un-catalogued NUMBERS;
  //     this catches sourceless LEADS). Windowed on first_contact_at — the
  //     SAME basis /leads-by-source windows on — so this counts exactly the
  //     rows that land in that panel's 'Unattributed' bucket (created_at can
  //     differ for imported/backfilled leads). Both comparison sides are
  //     coerced to naive ET wall-clock — a bare timestamptz against the naive
  //     ET-date RHS would resolve the week boundary at UTC midnight in a UTC
  //     session (4-5h shifted week).
  try {
    const unattributed = await excludeInternalLeads(
      db('leads')
        .whereNull('lead_source_id')
        // Deleted leads are out of every Leads surface — don't nag on them.
        .whereNull('deleted_at')
        // Mirror /leads-by-source: a null-source email/referral lead falls
        // back to its own direct bucket there ('Email (direct)' / 'Referral
        // (direct)'), so it is deliberate attribution, not a gap — only leads
        // that would land in the 'Unattributed' row count here. COALESCE keeps
        // null-channel rows counted (NULL NOT IN (...) is never true).
        .whereRaw("COALESCE(first_contact_channel, '') NOT IN ('email', 'referral')")
        // The same prospect population every lead denominator counts: a
        // non-engaged row or a second win is not a gap to nag about.
        .modify(scopeToProspects)
        .whereRaw("(first_contact_at AT TIME ZONE 'America/New_York') >= ((NOW() AT TIME ZONE 'America/New_York')::date - INTERVAL '6 days')"),
    ).select('leads.id');
    const count = unattributed?.length || 0;
    if (count > 0) {
      alerts.push({
        id: 'leads_unattributed_7d',
        kind: 'action',
        severity: 'warn',
        count,
        members: queueMembers(unattributed.map((r) => r.id)),
        label: `${count} lead${count === 1 ? '' : 's'} this week missing a source`,
        href: '/admin/leads',
      });
    }
  } catch (err) { failures.push({ id: 'leads_unattributed_7d' }); logger.error(`[dashboard-alerts] leads_unattributed_7d: ${err.message}`); }
}

async function collectBuilderWarrantyExpiringAlert(alerts, failures) {
  // 13. Builder termite warranties expiring — open leads whose builder-provided
  //     coverage lapses inside the pitch window (or lapsed recently enough
  //     that the home is uncovered and still shopping). The shared
  //     whereBuilderWarrantyExpiring predicate carries the window (ET
  //     business-calendar boundaries, never a UTC ISO slice) and the
  //     open-status membership; the href drill applies the SAME predicate
  //     server-side, so the linked list shows exactly these leads.
  try {
    const expiringLeads = (await excludeInternalLeads(
      whereBuilderWarrantyExpiring(db('leads')),
    ).select('leads.id')) || [];
    const count = expiringLeads.length;
    if (count > 0) {
      alerts.push({
        id: 'builder_warranty_expiring',
        kind: 'action',
        severity: 'warn',
        count,
        // Membership-aware: a new lead entering the window must re-surface
        // the alert even if another left it at an unchanged count.
        members: queueMembers(expiringLeads.map((r) => r.id)),
        label: `${count} lead${count === 1 ? '' : 's'} with a builder termite warranty expiring soon`,
        href: '/admin/leads?builder_warranty=expiring',
      });
    }
  } catch (err) { failures.push({ id: 'builder_warranty_expiring' }); logger.error(`[dashboard-alerts] builder_warranty_expiring: ${err.message}`); }
}

async function collectDuplicateCustomersAlert(alerts, failures) {
  // Duplicate customers pending review: every pair the Duplicates page lists
  // (same phone, same address, same name) that has not been merged or marked
  // as separate. Counts pairs, not groups, so the number matches that page.
  // Unreadable "not a duplicate" answers are a failed read, never a count.
  try {
    const pairIds = (await require('./duplicate-pairs').customerDuplicatePairs(db)).map(({ id }) => id);
    if (pairIds.length > 0) {
      alerts.push({
        id: 'customer_duplicates_review',
        kind: 'action',
        severity: 'warn',
        count: pairIds.length,
        label: `${pairIds.length} possible duplicate customer${pairIds.length === 1 ? '' : 's'} to review`,
        href: '/admin/customers/duplicates',
        // members lets a bell dismissal re-surface when the SET changes, not
        // just the count — one pair resolved + one new pair must not stay
        // hidden behind an unchanged count for the dismissal window.
        members: queueMembers(pairIds),
      });
    }
  } catch (err) { failures.push({ id: 'customer_duplicates_review' }); logger.error(`[dashboard-alerts] customer_duplicates_review: ${err.message}`); }
}

async function computeDashboardAlertsUncached({ fresh = false } = {}) {
  const today = etDateString();
  const ctx = { today, fresh };
  // Single-query generators run in a 4-slot bounded pool. Generators whose
  // dependencies issue internal Promise.all fan-out (card-expiry exemptions,
  // closeout status probes bounded to 2x2=4, specialty quotes 2-way) run
  // sequentially in their own phase so total concurrent DB queries never
  // exceed ALERTS_QUERY_CONCURRENCY (4), while preserving exact output order.
  const specs = [
    { run: (a, f) => collectOverdue60Alert(a, f) },
    { run: (a, f) => collectFailedPaymentsAlert(a, f, ctx) },
    { run: (a, f) => collectUnmappedCallsAlert(a, f) },
    { run: (a, f) => collectCardsExpiringAlert(a, f), fanOut: true },
    { run: (a, f) => collectUnitReviewAlert(a, f) },
    { run: (a, f) => collectChurnRiskAlert(a, f) },
    { run: (a, f) => collectStaleDraftInvoicesAlert(a, f) },
    { run: (a, f) => collectCloseoutGapsAlert(a, f, ctx), fanOut: true },
    { run: (a, f) => collectPersistedAdminAlerts(a, f) },
    { run: (a, f) => collectPeopleAlerts(a, f), fanOut: true },
    { run: (a, f) => collectEstimatesExpiringAlert(a, f) },
    { run: (a, f) => collectAtRiskMrrAlert(a, f) },
    { run: (a, f) => collectAutopayCoverageLowAlert(a, f) },
    { run: (a, f) => collectLeadsUnattributedAlert(a, f) },
    { run: (a, f) => collectBuilderWarrantyExpiringAlert(a, f) },
    { run: (a, f) => collectDuplicateCustomersAlert(a, f) },
    { run: (a, f) => require('./specialty-quote-alerts').appendSpecialtyQuoteAlerts(a, f, { conn: db, queueMembers }), fanOut: true },
    { run: (a, f) => collectPortalEscalationsAlert(a, f) },
    { run: (a, f) => collectServiceRequestsAlert(a, f) },
  ];
  const slots = new Array(specs.length);
  const runSlot = (idx, run) => async () => {
    const slotAlerts = [];
    const slotFailures = [];
    await run(slotAlerts, slotFailures);
    slots[idx] = { alerts: slotAlerts, failures: slotFailures };
  };
  const pooled = specs.map((spec, idx) => (!spec.fanOut ? runSlot(idx, spec.run) : null)).filter(Boolean);
  await runBoundedPool(ALERTS_QUERY_CONCURRENCY, pooled);
  for (let idx = 0; idx < specs.length; idx += 1) {
    if (specs[idx].fanOut) await runSlot(idx, specs[idx].run)();
  }
  const alerts = [];
  const failures = [];
  for (const slot of slots) {
    alerts.push(...slot.alerts);
    failures.push(...slot.failures);
  }
  await attachStandingAnchors(alerts, today);

  // Everything not explicitly tagged above is a passive watch-state alarm; the
  // client separates do-this-now actions from alerts on `kind`, and urgent
  // fires from standing background health items on `tier`.
  return { asOf: today, alerts: alerts.map(applyAlertDefaults), failures };
}

// computeDashboardAlerts sits on two hot paths — the dashboard banner (60s
// route-cached) and the bell's /unread-count poll (every 30s per admin,
// UNcached). The generator battery now includes real aggregate work
// (mrr-breakdown's per-customer scan), so memoize the whole result briefly at
// module level; concurrent callers share one in-flight computation. Callers
// about to WRITE against current alert state (dismissals) pass { fresh: true }
// so a stale count is never persisted.
const ALERTS_MEMO_TTL_MS = 30 * 1000;
let alertsMemo = { at: 0, promise: null };
async function computeDashboardAlerts({ fresh = false } = {}) {
  if (!fresh && alertsMemo.promise && Date.now() - alertsMemo.at < ALERTS_MEMO_TTL_MS) {
    return alertsMemo.promise;
  }
  const promise = computeDashboardAlertsUncached({ fresh });
  alertsMemo = { at: Date.now(), promise };
  try {
    return await promise;
  } catch (err) {
    // Defensive — the uncached fn fail-softs per generator and shouldn't
    // reject, but never cache a rejection if it somehow does.
    alertsMemo = { at: 0, promise: null };
    throw err;
  }
}

// Reshape the alerts array into objects shaped like rows from the
// `notifications` table so the bell endpoint can prepend them onto the
// persisted feed without the renderer needing to know the difference.
//
// `id` is prefixed with `live:` — the renderer must skip the
// mark-as-read API call for these, since they aren't in the DB.
function toNotifications(alerts) {
  const now = new Date();
  return alerts.map((a) => ({
    id: `live:${a.id}`,
    recipient_type: 'admin',
    recipient_id: null,
    category: 'dashboard_alert',
    title: a.label + (a.amount ? ` ($${Math.round(a.amount).toLocaleString()})` : ''),
    body: null,
    icon: null,
    link: a.href,
    metadata: { priority: SEVERITY_TO_PRIORITY[a.severity] || 'normal', live: true, alertId: a.id, count: a.count, amount: a.amount },
    read_at: null,
    created_at: now,
  }));
}

module.exports = {
  computeDashboardAlerts,
  computeDashboardAlertsUncached,
  unsentEstimateDraftIds,
  expiringCardsQuery,
  toNotifications,
  __private: { resetCloseoutCarry: () => { closeoutGapCarry = { date: null, issueCounts: new Map() }; } },
  // Shared with routes/admin-leads.js so the bell's builder-warranty count
  // and its ?builder_warranty=expiring drill list can never disagree.
  whereBuilderWarrantyExpiring,
  DAILY_STANDING_ALERT_IDS,
};
