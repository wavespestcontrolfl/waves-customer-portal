'use strict';

/**
 * Read-only daily + Friday checks for the 5:30 AM ET Morning Ops & Money Audit email.
 * Every check runs inside runCheck() so a failing query fails closed as CHECK BROKE
 * instead of silently looking clean. Zero customer comms, zero writes, $0 API spend.
 */
const crypto = require('crypto');
const { etDateString, addETDays, etParts, formatETDayDate } = require('../utils/datetime-et');
const { toDateStr } = require('./auto-dispatch/dates');
const { resolveGeo } = require('./auto-dispatch/geo');
const { ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX, CONSULTATION_SERVICE_TYPE_SQL_REGEX } = require('./no-cost-visit-types');
const { MONTHLY_LANE_SQL, hasAuthoritativeZeroPrice } = require('./billing-lane');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { loadOwnerExceptionBrief, TRIAGE_REASON_LABELS, PROMISE_KIND_LABELS, safeSpokenCallerName } = require('./owner-exception-brief');
const { realName } = require('./admin-alert-names');
const { findRecentSpendWriteBreaches } = require('./spend-write-guard');
const { listParkedZelleReviewSummary } = require('./zelle-parked-review');
const { loadActionableUnsentDrafts } = require('./estimate-stuck-alert');
const { waitingSql } = require('./linked-day-jobs');
const {
  declinedCardSql,
  checkDeclinedCards,
  checkAiSpend,
  checkReviewWaits,
  checkReviewReplyWording,
  checkPaidLeadWaits,
  fridayAdLine,
} = require('./morning-ops-audit-list-checks');
const {
  loadNeverTriedBills, checkAutopayNeverTried, checkAgreedNotBooked, checkCodeNotLive,
} = require('./morning-ops-audit-gap-checks');
const { checkReportStock } = require('./morning-ops-stock-check');
const { checkShelfCount } = require('./morning-ops-shelf-count');
const { runAlertAuditChecks } = require('./morning-ops-alert-audit');
const { runAgentAuditChecks } = require('./morning-ops-agent-audit');
const { checkAdFillerRunning, checkPriceMatchStores } = require('./morning-ops-agent-results');
const { runNumberChecks } = require('./number-checks');
const { loadLsaSimulationLines } = require('./ads/lsa-simulation');

const MATT_WATCH_START = '2027-01-18';
const MATT_WATCH_SOLO_UNTIL = '2027-02-01';
const MATT_WATCH_END = '2027-02-14';
const URGENT_CALL_LOOKBACK_DAYS = 14;
const TRIAGE_HEADINGS = Object.freeze({
  after_hours_emergency: 'Emergency call',
  prior_complaint_unresolved: 'Complaint call',
  commercial_requires_quote: 'Commercial quote',
  quote_promised: 'Promised quote',
});
const PINNED_TRIAGE_REASONS = new Set(['after_hours_emergency', 'prior_complaint_unresolved']);

const shortName = (first, last) => {
  const f = String(first || '').trim();
  const l = String(last || '').trim();
  if (!f && !l) return 'Customer';
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
};

const fmtUsd = (n) => `$${Math.round(Number(n || 0)).toLocaleString('en-US')}`;
const fmtUsdCents = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const shortPayerName = (raw) => {
  const parts = String(raw || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Unknown payer';
  return parts.length === 1 ? parts[0] : shortName(parts[0], parts[parts.length - 1]);
};
const displayPersonName = (row) => {
  const known = realName(row);
  if (known) return shortPayerName(known);
  const spoken = safeSpokenCallerName(row?.extracted_caller_name);
  return spoken ? `${shortPayerName(spoken)} (caller said)` : 'Unknown caller';
};
const shortETDateTag = (ts) => {
  if (!ts) return '';
  const dt = new Date(ts);
  if (Number.isNaN(dt.getTime())) return '';
  return ` (${formatETDayDate(dt).replace(/^[A-Za-z]+,\s*/, '')})`;
};
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const etDayOffset = (nowDate, n) => etDateString(addETDays(nowDate, n));
const ymd = (v) => toDateStr(v) || '';
const isSoon = (dt, d2) => Boolean(dt && dt <= d2);
const idHash = (ids) => crypto.createHash('sha1').update(String(ids || '')).digest('hex').slice(0, 10);

async function runCheck(key, label, fn) {
  try {
    const out = await fn();
    return {
      key,
      label,
      ok: true,
      error: null,
      items: Array.isArray(out?.items) ? out.items : [],
      meta: out?.meta || {},
    };
  } catch (err) {
    return {
      key,
      label,
      ok: false,
      error: err?.code || err?.name || 'query_failed',
      items: [],
      meta: {},
    };
  }
}

async function checkUpcomingPrices(conn, nowDate, brief) {
  const today = etDateString(nowDate);
  const d2 = etDayOffset(nowDate, 2);
  const d7 = etDayOffset(nowDate, 7);
  const d30 = etDayOffset(nowDate, 30);
  const items = [];
  const ps = brief?.priceSummary || {};
  if (ps.totalCount > 0) {
    const dollars = num(ps.underbilledTotal) + num(ps.overbilledTotal) + num(ps.missingPriceTotal);
    items.push({
      key: `price-proposals:${ps.totalCount}:${Math.round(dollars)}`,
      bucket: 'adam',
      title: `${ps.totalCount} upcoming visit price fix${ps.totalCount === 1 ? '' : 'es'} (${fmtUsd(dollars)} swing)`,
      detail: `${ps.underbilledCount || 0} underbilled, ${ps.overbilledCount || 0} overbilled, ${ps.missingPriceCount || 0} missing price`,
      dollarImpact: dollars,
      urgent48h: true,
      link: '/admin/dispatch',
    });
  }
  const zeroRes = await conn.raw(`
    SELECT ss.id, ss.scheduled_date, ss.service_type, ss.estimated_price, ss.primary_line_price, c.first_name, c.last_name
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.scheduled_date BETWEEN ? AND ?
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped', 'no_show', 'rescheduled')
      AND COALESCE(ss.is_callback, false) = false
      AND COALESCE(ss.followup_included, false) = false
      AND ss.prepaid_at IS NULL AND ss.annual_prepay_term_id IS NULL
      AND COALESCE(ss.prepaid_amount, 0) <= 0
      AND COALESCE(LOWER(c.billing_mode), '') NOT IN ('monthly', 'monthly_membership')
      AND COALESCE(ss.estimated_price, 0) <= 0
      AND NOT (COALESCE(ss.service_type, '') ~* ?)
      AND NOT (COALESCE(ss.service_type, '') ~* ?)
      AND NOT EXISTS (SELECT 1 FROM visit_billing_dispositions vbd WHERE vbd.scheduled_service_id = ss.id)
      AND c.active = true AND c.deleted_at IS NULL AND c.churned_at IS NULL
    ORDER BY ss.scheduled_date ASC
  `, [today, d7, ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX, CONSULTATION_SERVICE_TYPE_SQL_REGEX]);
  // A visit made free on purpose is not a missing price.
  const unpriced = (zeroRes?.rows || []).filter((r) => !hasAuthoritativeZeroPrice(r.estimated_price, r.primary_line_price)).slice(0, 10);
  for (const r of unpriced) {
    const dt = ymd(r.scheduled_date);
    items.push({
      key: `zero-visit:${r.id}`,
      bucket: 'office',
      title: `$0 billable visit: ${shortName(r.first_name, r.last_name)} (${dt.slice(5, 10)})`,
      detail: `${r.service_type || 'Visit'} has no price set`,
      dollarImpact: 0,
      urgent48h: isSoon(dt, d2),
      link: '/admin/dispatch',
    });
  }
  const clonedRes = await conn.raw(`
    SELECT ss.id, ss.scheduled_date, ss.service_type, ss.estimated_price, c.first_name, c.last_name
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.scheduled_date BETWEEN ? AND ?
      AND ss.recurring_parent_id IS NOT NULL
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped')
      AND ss.service_type ~* '(initial|setup)'
    ORDER BY ss.scheduled_date ASC LIMIT 10
  `, [today, d30]);
  for (const r of clonedRes?.rows || []) {
    const dt = ymd(r.scheduled_date);
    items.push({
      key: `cloned-setup:${r.id}`,
      bucket: 'adam',
      title: `Cloned initial/setup visit: ${shortName(r.first_name, r.last_name)} (${dt.slice(5, 10)})`,
      detail: `${r.service_type} (${fmtUsd(r.estimated_price)}) on recurring child`,
      dollarImpact: num(r.estimated_price),
      urgent48h: isSoon(dt, d2),
      link: '/admin/dispatch',
    });
  }
  return { items };
}

async function checkUpcomingIntervals(conn, nowDate) {
  const today = etDateString(nowDate);
  const d2 = etDayOffset(nowDate, 2);
  const d7 = etDayOffset(nowDate, 7);
  const items = [];
  const dupRes = await conn.raw(`
    SELECT ss.customer_id, ss.scheduled_date, LOWER(COALESCE(ss.service_type, '')) AS st,
           COALESCE(ss.property_id::text, LOWER(COALESCE(ss.service_address_line1, ''))) AS prop_key,
           COUNT(*)::int AS cnt, MIN(c.first_name) AS first_name, MIN(c.last_name) AS last_name
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.scheduled_date BETWEEN ? AND ?
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'skipped', 'rescheduled')
    GROUP BY ss.customer_id, ss.scheduled_date, LOWER(COALESCE(ss.service_type, '')),
             COALESCE(ss.property_id::text, LOWER(COALESCE(ss.service_address_line1, '')))
    HAVING COUNT(*) > 1
    ORDER BY ss.scheduled_date ASC LIMIT 10
  `, [today, d7]);
  for (const r of dupRes?.rows || []) {
    const dt = ymd(r.scheduled_date);
    items.push({
      key: `dup-visit:${r.customer_id}:${dt}:${r.st}`,
      bucket: 'office',
      title: `Duplicate same-day visit: ${shortName(r.first_name, r.last_name)} (${dt.slice(5, 10)})`,
      detail: `${r.cnt} copies of ${r.st || 'service'} scheduled`,
      dollarImpact: 0,
      urgent48h: isSoon(dt, d2),
      link: '/admin/dispatch',
    });
  }
  const cutoff = new Date(nowDate.getTime() - 48 * 3600 * 1000);
  const estRes = await conn.raw(`
    SELECT e.id, COALESCE(NULLIF(e.onetime_total, 0), NULLIF(e.annual_total, 0), NULLIF(e.monthly_total, 0), 0)::numeric AS est_total,
           c.first_name, c.last_name
    FROM estimates e
    JOIN customers c ON c.id = e.customer_id
    WHERE e.status = 'accepted'
      AND e.archived_at IS NULL
      AND COALESCE(e.accepted_at, e.updated_at) <= ?
      AND COALESCE(e.accepted_at, e.updated_at) >= NOW() - INTERVAL '30 days'
      AND c.active = true AND c.deleted_at IS NULL AND c.churned_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM scheduled_services ss
        WHERE ss.customer_id = e.customer_id
          AND (e.property_id IS NULL OR ss.property_id IS NOT DISTINCT FROM e.property_id)
          AND ss.created_at >= COALESCE(e.accepted_at, e.updated_at) - INTERVAL '2 days'
          AND COALESCE(ss.status, '') NOT IN ('cancelled', 'canceled')
      )
    ORDER BY COALESCE(e.accepted_at, e.updated_at) ASC LIMIT 10
  `, [cutoff]);
  for (const r of estRes?.rows || []) {
    items.push({
      key: `accepted-no-visit:${r.id}`,
      bucket: 'office',
      title: `Accepted quote missing Visit 1: ${shortName(r.first_name, r.last_name)}`,
      detail: `${fmtUsd(r.est_total)} accepted >48h ago with no visit booked`,
      dollarImpact: num(r.est_total),
      urgent48h: true,
      link: '/admin/estimates',
    });
  }
  return { items };
}

async function checkChurnAndPins(conn, nowDate) {
  const today = etDateString(nowDate);
  const d2 = etDayOffset(nowDate, 2);
  const d3 = etDayOffset(nowDate, 3);
  const items = [];
  const churnRes = await conn.raw(`
    SELECT ss.id, ss.scheduled_date, c.first_name, c.last_name
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.scheduled_date >= ?
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped')
      AND (c.active = false OR c.churned_at IS NOT NULL)
    ORDER BY ss.scheduled_date ASC LIMIT 10
  `, [today]);
  for (const r of churnRes?.rows || []) {
    const dt = ymd(r.scheduled_date);
    items.push({
      key: `churn-visit:${r.id}`,
      bucket: 'office',
      title: `Churned account has visit: ${shortName(r.first_name, r.last_name)} (${dt.slice(5, 10)})`,
      detail: 'Cancel or reactivate customer before dispatch',
      dollarImpact: 0,
      urgent48h: Boolean(dt && dt <= d2),
      link: '/admin/customers',
    });
  }
  const pinRes = await conn.raw(`
    SELECT ss.id, ss.scheduled_date, ss.lat, ss.lng,
           ss.service_address_line1, ss.service_address_city, ss.service_address_zip,
           c.address_line1 AS customer_address_line1, c.city AS customer_city, c.zip AS customer_zip,
           c.first_name, c.last_name,
           COALESCE(cp.latitude, c.latitude) AS customer_latitude,
           COALESCE(cp.longitude, c.longitude) AS customer_longitude
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    LEFT JOIN customer_properties cp ON cp.id = ss.property_id
    WHERE ss.scheduled_date BETWEEN ? AND ?
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped')
    ORDER BY ss.scheduled_date ASC LIMIT 200
  `, [today, d3]);
  for (const r of (pinRes?.rows || []).filter((row) => !resolveGeo(row)).slice(0, 10)) {
    const dt = ymd(r.scheduled_date);
    items.push({
      key: `unpinned-72h:${r.id}`,
      bucket: 'office',
      title: `Unpinned visit in 72h: ${shortName(r.first_name, r.last_name)} (${dt.slice(5, 10)})`,
      detail: 'Missing map pin coordinates for routing',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/dispatch',
    });
  }
  return { items };
}

// Bills listed in the failed-card line or the AutoPay line are left out, so one bill is listed once.
// A bill made out to a payer is collected from the payer. One whose payer was set later stays, so that somebody chases it.
async function lateBillItems(conn, today, nowDate) {
  const neverTried = (await loadNeverTriedBills(conn, nowDate)).map((bill) => bill.id);
  const overdueRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt, STRING_AGG(id::text, ',' ORDER BY id) AS ids,
           COALESCE(SUM(GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0)), 0)::numeric AS open_total
    FROM invoices
    WHERE archived_at IS NULL
      AND status IN ('sent', 'viewed', 'overdue')
      AND GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0) > 0
      AND payer_id IS NULL AND payer_statement_id IS NULL
      AND due_date < ?::date - INTERVAL '7 days' AND NOT ${declinedCardSql('invoices')}
      AND NOT (id = ANY(?::uuid[]))
  `, [today, neverTried]);
  const ov = overdueRes?.rows?.[0];
  if (num(ov?.cnt) === 0) return [];
  return [{
    key: `overdue-invoices:${idHash(ov.ids)}`,
    ids: String(ov.ids).split(','),
    bucket: 'office',
    title: `${ov.cnt} invoice${num(ov.cnt) === 1 ? '' : 's'} >7d past due (${fmtUsd(ov.open_total)})`,
    detail: 'Open Invoices to follow up on collections',
    dollarImpact: num(ov.open_total),
    urgent48h: false,
    link: '/admin/invoices',
  }];
}

async function checkYesterdayCloseout(conn, nowDate) {
  const today = etDateString(nowDate);
  const yesterday = etDayOffset(nowDate, -1);
  const items = [];
  const openRes = await conn.raw(`
    SELECT ss.id, ss.status, ss.estimated_price, c.first_name, c.last_name
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.scheduled_date = ?
      AND COALESCE(ss.status, 'pending') IN ('pending', 'confirmed', 'en_route', 'on_site', 'rescheduled')
      AND ss.held_at IS NULL
    ORDER BY ss.id ASC
  `, [yesterday]);
  if ((openRes?.rows || []).length > 0) {
    const rows = openRes.rows;
    const sum = rows.reduce((s, r) => s + num(r.estimated_price), 0);
    items.push({
      key: `yesterday-open:${yesterday}:${rows.length}`,
      bucket: 'office',
      title: `${rows.length} stop${rows.length === 1 ? '' : 's'} from yesterday still open (${fmtUsd(sum)})`,
      detail: rows.slice(0, 3).map((r) => shortName(r.first_name, r.last_name)).join(', '),
      dollarImpact: sum,
      urgent48h: true,
      link: '/admin/dispatch',
    });
  }
  const uninvRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt, COALESCE(SUM(ss.estimated_price), 0)::numeric AS total,
           STRING_AGG(ss.id::text, ',' ORDER BY ss.id) AS ids
    FROM scheduled_services ss JOIN customers c ON c.id = ss.customer_id
    WHERE ss.status = 'completed' AND ss.scheduled_date >= ?::date - INTERVAL '60 days'
      AND COALESCE(ss.estimated_price, 0) > 0 AND COALESCE(ss.is_callback, false) = false
      AND COALESCE(ss.followup_included, false) = false AND ss.prepaid_at IS NULL AND NOT ${waitingSql('ss')}
      AND ss.annual_prepay_term_id IS NULL AND COALESCE(ss.prepaid_amount, 0) <= 0
      AND NOT (${MONTHLY_LANE_SQL} AND (ss.recurring_parent_id IS NOT NULL OR COALESCE(ss.is_recurring, false) = true))
      AND NOT (COALESCE(ss.service_type, '') ~* ?)
      AND NOT EXISTS (SELECT 1 FROM visit_billing_dispositions vbd
        WHERE vbd.scheduled_service_id = ss.id
          AND ((vbd.disposition NOT IN ('billed', 'invoiced') AND NOT (vbd.disposition = 'billed_elsewhere' AND vbd.invoice_id IS NOT NULL))
            OR EXISTS (SELECT 1 FROM invoices vi WHERE vi.id = vbd.invoice_id
              AND vi.archived_at IS NULL AND COALESCE(vi.status, '') NOT IN ('void', 'cancelled', 'canceled'))))
      AND NOT EXISTS (SELECT 1 FROM invoices i LEFT JOIN service_records sr ON sr.id = i.service_record_id LEFT JOIN visit_completion_packet_items vcpi ON vcpi.invoice_id = i.id
        WHERE (i.scheduled_service_id = ss.id OR sr.scheduled_service_id = ss.id OR vcpi.scheduled_service_id = ss.id)
          AND i.archived_at IS NULL AND COALESCE(i.status, '') NOT IN ('void', 'cancelled', 'canceled'))
  `, [today, ALWAYS_FREE_SERVICE_TYPE_SQL_REGEX]);
  const uninv = uninvRes?.rows?.[0];
  if (num(uninv?.cnt) > 0) {
    items.push({
      key: `unbilled-completed:${idHash(uninv.ids)}`,
      ids: String(uninv.ids).split(','),
      bucket: 'office',
      title: `${uninv.cnt} completed stop${num(uninv.cnt) === 1 ? '' : 's'} not invoiced (${fmtUsd(uninv.total)})`,
      detail: 'Billable completed visits in last 60 days missing invoice',
      dollarImpact: num(uninv.total),
      urgent48h: false,
      link: '/admin/invoices',
    });
  }
  items.push(...await lateBillItems(conn, today, nowDate));
  return { items };
}

async function checkPaymentsAndQuotes(conn, nowDate, loadDrafts = loadActionableUnsentDrafts) {
  const items = [];
  const allDrafts = await loadDrafts({ now: nowDate, conn, lookbackDays: 30, pricedOnly: true });
  const drafts = (allDrafts || []).filter((d) => num(d.oneTimeTotal || d.annualTotal || d.monthlyTotal) > 0);
  if (drafts.length > 0) {
    const ids = drafts.map((d) => String(d.id)).sort().join(',');
    const total = drafts.reduce((sum, d) => sum + num(d.oneTimeTotal || d.annualTotal || d.monthlyTotal), 0);
    items.push({
      key: `unsent-drafts:${idHash(ids)}`,
      ids: ids.split(','),
      bucket: 'adam',
      title: `${drafts.length} unsent quote draft${drafts.length === 1 ? '' : 's'} >24h (${fmtUsd(total)})`,
      detail: 'Review and send or archive in Estimates',
      dollarImpact: total,
      urgent48h: false,
      link: '/admin/estimates',
    });
  }
  const zelleRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt
    FROM notifications
    WHERE recipient_type = 'admin'
      AND done_at IS NULL
      AND COALESCE(metadata->>'feed', '') <> 'activity'
      AND (LOWER(COALESCE(category, '')) LIKE '%zelle%' OR LOWER(COALESCE(metadata->>'dedupeKey', '')) LIKE '%zelle%')
  `);
  const zc = num(zelleRes?.rows?.[0]?.cnt);
  if (zc > 0) {
    items.push({
      key: `unlinked-zelle:${zc}`,
      bucket: 'office',
      title: `${zc} unread Zelle payment alert${zc === 1 ? '' : 's'}`,
      detail: 'Review Zelle payment notice in Bell',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/dashboard?bell=open',
    });
  }
  return { items };
}

function formatParkedZelleDetail(row) {
  const hint = row.recentPaidZelle;
  if (hint?.ambiguous) return 'Multiple matching accounts with recent Zelle payments — check Invoices';
  if (hint?.multiple_parked_notices) return `${hint.competing_parked_count || 2} competing parked transfers — check all in Invoices`;
  if (hint) {
    const bal = hint.open_balance_complete && hint.open_balance_cents != null
      ? fmtUsdCents(hint.open_balance_cents)
      : 'unavailable';
    const invWord = hint.invoice_count === 1 ? '1 inv' : `${hint.invoice_count} invs`;
    return `Recent unlinked Zelle paid (${invWord}, ${fmtUsdCents(hint.total_paid_cents)}); open balance ${bal}`;
  }
  if (row.openCandidateCount > 0) {
    return `${row.openCandidateCount} open candidate invoice${row.openCandidateCount === 1 ? '' : 's'} — review in Invoices`;
  }
  return 'No matching open invoice — check account before ignoring';
}

async function checkParkedZelleNotices(conn, nowDate, listSummary = listParkedZelleReviewSummary) {
  const summary = await listSummary({ now: nowDate.getTime(), database: conn, limit: 50 });
  const items = summary.actionable.map((row) => {
    const amt = row.amountCents != null ? fmtUsdCents(row.amountCents) : 'amount unknown';
    return {
      key: `parked-zelle:${row.id}`,
      bucket: 'office',
      title: `Parked Zelle: ${shortPayerName(row.payerName)} · ${amt} (${row.daysParked}d parked)`,
      detail: formatParkedZelleDetail(row),
      dollarImpact: row.amountCents != null ? row.amountCents / 100 : 0,
      urgent48h: true,
      link: '/admin/invoices',
    };
  });
  if (summary.actionableTruncated && summary.actionableTotal > summary.actionable.length) {
    const extra = summary.actionableTotal - summary.actionable.length;
    items.push({
      key: `parked-zelle:overflow:${extra}`,
      bucket: 'office',
      title: `${extra} more parked Zelle transfer${extra === 1 ? '' : 's'} waiting in Invoices`,
      detail: 'Open Invoices to review all remaining parked Zelle transfers',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/invoices',
    });
  }
  if (!summary.complete) {
    items.push({
      key: 'parked-zelle:scan-truncated',
      bucket: 'adam',
      title: 'Parked Zelle audit scan hit safety cap',
      detail: 'Open Invoices directly — additional parked transfers may not be listed',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/invoices',
    });
  }
  return {
    items,
    meta: { totalParked: summary.totalParked, silentUnlinkedCount: summary.silentUnlinkedCount },
  };
}

function dedupeUrgentCalls(calls = []) {
  const grouped = new Map();
  for (const c of calls) {
    const key = c.resolved_customer_id ? `cust:${c.resolved_customer_id}:${c.reason_code}` : `row:${c.id}`;
    const existing = grouped.get(key);
    const extra = Number(c.extra_count || 0);
    if (existing) existing.extraCount += 1 + extra;
    else grouped.set(key, { row: c, extraCount: extra });
  }
  return [...grouped.values()];
}

function dedupeOverduePromises(promises = []) {
  const grouped = new Map();
  for (const p of promises) {
    const key = p.resolved_customer_id ? `cust:${p.resolved_customer_id}:${p.kind}` : `row:${p.id}`;
    const existing = grouped.get(key);
    const extra = Number(p.extra_count || 0);
    if (existing) existing.extraCount += 1 + extra;
    else grouped.set(key, { row: p, extraCount: extra });
  }
  return [...grouped.values()];
}

const moreTag = (n) => (n > 0 ? ` (+${n} more)` : '');

function mapBriefHoldsAndPromises(brief) {
  if (!brief) return [];
  const items = [];
  for (const { row: c, extraCount } of dedupeUrgentCalls(brief.urgentCalls || [])) {
    const isCommercial = c.reason_code === 'commercial_requires_quote';
    const heading = TRIAGE_HEADINGS[c.reason_code] || 'Urgent call';
    const reason = TRIAGE_REASON_LABELS[c.reason_code] || 'Urgent call follow-up';
    items.push({
      key: `urgent-call:${c.id}`,
      bucket: isCommercial ? 'adam' : 'office',
      title: `${heading}: ${displayPersonName(c)}`,
      detail: `${reason}${shortETDateTag(c.call_at || c.created_at)}${moreTag(extraCount)}`,
      dollarImpact: 0,
      urgent48h: true,
      priorityPin: PINNED_TRIAGE_REASONS.has(c.reason_code),
      link: '/admin/communications',
    });
  }
  for (const { row: p, extraCount } of dedupeOverduePromises(brief.overduePromises || [])) {
    const label = PROMISE_KIND_LABELS[p.kind] || String(p.kind || 'follow_up').replace(/_/g, ' ');
    items.push({
      key: `overdue-promise:${p.id}`,
      bucket: 'office',
      title: `Overdue Waves promise: ${displayPersonName(p)}`,
      detail: `${label} past due${shortETDateTag(p.effective_due_at || p.created_at)}${moreTag(extraCount)}`,
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/communications',
    });
  }
  return items;
}

async function checkHoldsPromisesComms(conn, nowDate, brief) {
  const items = mapBriefHoldsAndPromises(brief);
  const holdRes = await conn.raw(`
    SELECT id,
           CASE
             WHEN LOWER(COALESCE(metadata->>'dedupeKey', '')) LIKE '%wdo%' THEN 'wdo'
             ELSE category
           END AS category,
           created_at
    FROM notifications
    WHERE recipient_type = 'admin'
      AND done_at IS NULL
      AND COALESCE(metadata->>'feed', '') <> 'activity'
      AND COALESCE(metadata->>'dedupeKey', '') NOT LIKE 'series-price-guard:cancelled-root:%'
      AND COALESCE(metadata->>'dedupeKey', '') NOT LIKE 'termite-quote-hot-unfollowed:%'
      AND (
        category IN ('complaint', 'safety', 'cancellation', 'refund', 'dispute', 'termite', 'wdo')
        OR LOWER(COALESCE(metadata->>'dedupeKey', '')) ~ '(complaint|safety|cancel|refund|dispute|termite|wdo|unpinned)'
      )
    ORDER BY created_at ASC LIMIT 1
  `);
  const oldestHold = holdRes?.rows?.[0] || null;
  const failSmsRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt
    FROM sms_log
    WHERE direction = 'outbound'
      AND status IN ('failed', 'undelivered')
      AND created_at >= NOW() - INTERVAL '24 hours'
  `);
  const failedSms = num(failSmsRes?.rows?.[0]?.cnt);
  if (failedSms > 0) {
    items.push({
      key: `failed-sms-24h:${etDateString(nowDate)}:${failedSms}`,
      bucket: 'office',
      title: `${failedSms} failed/undelivered outbound text${failedSms === 1 ? '' : 's'} (24h)`,
      detail: 'Check Communications for carrier bounces',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/communications',
    });
  }
  return { items, meta: { oldestHold } };
}

function routeFillAuditDetail(rf, badCount) {
  if (rf.error) return { suffix: rf.error, detail: String(rf.error).slice(0, 80) };
  const p = rf.portfolio;
  if (p?.tripped) return { suffix: 'portfolio', detail: `Monthly ad spend reached $${p.monthSpend} of $${p.capDollars} cap` };
  if (p?.error) return { suffix: 'portfolio', detail: `Portfolio spend watch error: ${String(p.error).slice(0, 60)}` };
  if (p?.syncIncomplete) return { suffix: 'portfolio', detail: `Ad spend sync incomplete (${(p.staleJobs || []).join(', ')})` };
  if (badCount > 0) return { suffix: badCount, detail: `${badCount} campaign(s) tripped guard or failed push` };
  return null;
}

async function checkRouteFillSetting(conn) {
  const rfRow = await conn('system_settings').where({ key: 'ads.route_fill.last' }).first('value');
  if (!rfRow?.value) return null;
  const rf = typeof rfRow.value === 'string' ? JSON.parse(rfRow.value) : rfRow.value;
  const campaigns = Array.isArray(rf?.campaigns) ? rf.campaigns : [];
  const badCount = campaigns.filter((c) => c && (c.push?.ok === false || c.targets?.ok === false || c.cpa_guard?.tripped || c.monthly_cap_guard?.tripped)).length;
  const hit = routeFillAuditDetail(rf || {}, badCount);
  if (!hit) return null;
  return {
    key: `ads-route-fill:${hit.suffix}`,
    bucket: 'adam',
    title: 'Ad Filler reported an error or spend guard trip',
    detail: hit.detail,
    dollarImpact: 0,
    urgent48h: false,
    link: '/admin/ads',
  };
}

async function checkAdsAndLeads(conn, nowDate) {
  const items = [];
  const rfItem = await checkRouteFillSetting(conn);
  if (rfItem) items.push(rfItem);
  const since48h = new Date(nowDate.getTime() - 48 * 3600 * 1000);
  const gFail = await conn('google_ads_conversion_uploads')
    .whereIn('status', ['failed', 'partial_success'])
    .where('validate_only', false)
    .where('updated_at', '>=', since48h)
    .count({ cnt: 'id' }).first();
  const mFail = await conn('meta_conversion_uploads')
    .where({ status: 'failed', test_mode: false })
    .where('updated_at', '>=', since48h)
    .count({ cnt: 'id' }).first();
  const convFails = num(gFail?.cnt) + num(mFail?.cnt);
  if (convFails > 0) {
    items.push({
      key: `ads-conv-fail:${etDateString(nowDate)}:${convFails}`,
      bucket: 'adam',
      title: `${convFails} ad conversion upload failure${convFails === 1 ? '' : 's'} (48h)`,
      detail: `Google: ${num(gFail?.cnt)}, Meta: ${num(mFail?.cnt)}`,
      dollarImpact: 0,
      urgent48h: false,
      link: '/admin/ads',
    });
  }
  const callsRow = await conn('call_log')
    .where({ direction: 'inbound' })
    .where('created_at', '>=', since48h)
    .modify((q) => whereNotSandboxCall(q))
    .count({ cnt: 'id' }).first();
  if (num(callsRow?.cnt) === 0) {
    items.push({
      key: `lead-call-silence:${etDateString(nowDate)}`,
      bucket: 'adam',
      title: 'Zero inbound phone calls logged in 48h',
      detail: 'Verify RingCentral webhook and phone lines',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/communications',
    });
  }
  const lsaSimulation = await loadLsaSimulationLines(conn, nowDate);
  return lsaSimulation.length ? { items, meta: { lsaSimulation } } : { items };
}

// Each morning until it is fixed (owner 2026-12-30). The nightly check itself failing shows as a failing job above it.
async function checkBrokenLookups(conn) {
  const { readBrokenLookups, lookupWords } = require('./broken-lookups-check');
  const broken = (await readBrokenLookups(conn))?.broken || [];
  if (!broken.length) return { items: [] };
  return { items: [{
    key: `broken-lookups:${broken.join(',')}`,
    bucket: 'adam',
    title: `${broken.length} Ask Waves look-up${broken.length === 1 ? '' : 's'} broken, on Claude's list`,
    detail: broken.slice(0, 3).map(lookupWords).join(', '),
    dollarImpact: 0,
    urgent48h: true,
    link: '/admin/agents',
  }] };
}

async function checkSpendAndCrons(conn, nowDate) {
  const items = [];
  const breaches = await findRecentSpendWriteBreaches(conn, { now: nowDate });
  if (num(breaches?.count) > 0) {
    items.push({
      key: `spend-guard:${etDateString(nowDate)}:${breaches.count}`,
      bucket: 'adam',
      title: `${breaches.count} AI spend/write guard breach${breaches.count === 1 ? '' : 'es'} (48h)`,
      detail: 'Check Agents log for runaway loop or spend spike',
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/agents',
    });
  }
  const jobRes = await conn.raw(`
    SELECT job_name, consecutive_failures, last_status
    FROM job_health
    WHERE consecutive_failures > 0
       OR (last_status = 'deploy_interrupted' AND updated_at >= NOW() - INTERVAL '24 hours')
    ORDER BY consecutive_failures DESC, job_name ASC LIMIT 10
  `);
  const jobs = jobRes?.rows || [];
  const failedJobs = jobs.filter((j) => num(j.consecutive_failures) > 0);
  const cutOffJobs = jobs.filter((j) => num(j.consecutive_failures) === 0);
  if (failedJobs.length > 0) {
    items.push({
      key: `failed-jobs:${failedJobs.map((j) => `${j.job_name}:${j.consecutive_failures}`).join(',')}`,
      bucket: 'adam',
      title: `${failedJobs.length} background cron${failedJobs.length === 1 ? '' : 's'} failing`,
      detail: failedJobs.slice(0, 3).map((j) => `${j.job_name} (${j.consecutive_failures})`).join(', '),
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/agents',
    });
  }
  // A restart stopped these mid-run; the job itself did not fail.
  if (cutOffJobs.length > 0) {
    items.push({
      key: `cut-off-jobs:${cutOffJobs.map((j) => j.job_name).join(',')}`,
      bucket: 'adam',
      title: `${cutOffJobs.length} background job${cutOffJobs.length === 1 ? '' : 's'} cut off by a code update`,
      detail: cutOffJobs.slice(0, 3).map((j) => j.job_name).join(', '),
      dollarImpact: 0,
      urgent48h: true,
      link: '/admin/agents',
    });
  }
  return { items };
}

// Read-only watchdog (owner 2026-12-20): flag any unread urgent/high-stakes bell closed by quiet-72h in 24h.
async function checkUnreadCriticalBells(conn, nowDate) {
  const cutoff3d = new Date(nowDate.getTime() - 72 * 3600 * 1000);
  const res = await conn.raw(`
    SELECT COUNT(*)::int AS cnt
    FROM notifications
    WHERE recipient_type = 'admin'
      AND done_at IS NULL
      AND COALESCE(metadata->>'feed', '') <> 'activity'
      AND created_at <= ?
      AND (
        category IN ('missed_call', 'regulatory_email_alert', 'review_low_rating', 'estimate_stuck')
        OR (category = 'payment' AND COALESCE(metadata->'card'->>'severity', '') = 'needs-you')
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'email-regulatory:%'
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'api-alert-email-%'
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'content-approval-unauth%'
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'accepted-schedule:%'
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'reservice-booked:%'
        OR COALESCE(metadata->>'dedupeKey', '') LIKE 'bid-desk:new:%'
      )
  `, [cutoff3d]);
  const cnt = num(res?.rows?.[0]?.cnt);
  const items = cnt > 0 ? [{
    key: `unread-critical-bells:${cnt}`,
    bucket: 'adam',
    title: `${cnt} critical bell alert${cnt === 1 ? '' : 's'} open >3 days`,
    detail: 'Regulatory, security, payment, missed call, low review, re-service, bid, or plan review',
    dollarImpact: 0,
    urgent48h: true,
    link: '/admin/dashboard?bell=open',
  }] : [];
  return { items };
}

async function checkMattLaunchWatch(conn, nowDate) {
  const today = etDateString(nowDate);
  if (today < MATT_WATCH_START || today > MATT_WATCH_END) {
    return { items: [], meta: { skipped: 'outside_window' } };
  }
  const items = [];
  if (today < MATT_WATCH_SOLO_UNTIL) {
    const soloRes = await conn.raw(`
      SELECT COUNT(*)::int AS cnt
      FROM scheduled_services ss
      JOIN technicians t ON t.id = ss.technician_id
      WHERE ss.scheduled_date >= ?
        AND ss.scheduled_date < ?
        AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped')
        AND LOWER(COALESCE(t.name, '')) LIKE '%matt%'
    `, [today, MATT_WATCH_SOLO_UNTIL]);
    const solo = num(soloRes?.rows?.[0]?.cnt);
    if (solo > 0) {
      items.push({
        key: `matt-early-solo:${solo}`,
        bucket: 'adam',
        title: `${solo} solo stop${solo === 1 ? '' : 's'} assigned to Matt before Feb 1`,
        detail: 'Ride-along period runs through Jan 31',
        dollarImpact: 0,
        urgent48h: true,
        link: '/admin/dispatch',
      });
    }
  }
  const storeRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt FROM technicians
    WHERE active = true AND (supply_store IS NULL OR TRIM(supply_store) = '')
  `);
  if (num(storeRes?.rows?.[0]?.cnt) > 0) {
    items.push({
      key: `tech-missing-store:${storeRes.rows[0].cnt}`,
      bucket: 'adam',
      title: 'Active technician missing supply store assignment',
      detail: 'Set their SiteOne store: the Monday buy list uses it',
      dollarImpact: 0,
      urgent48h: false,
      link: '/admin/inventory',
    });
  }
  return { items };
}

// The job form opens a product with no unit in weight ounces, wrong for a liquid or a bag (owner 2026-12-24, Delta Dust).
async function loadNoUnitLines(conn) {
  const res = await conn.raw(`
    SELECT name FROM products_catalog
    WHERE active = true AND tech_selectable = true AND COALESCE(category, '') <> 'supplies'
      AND NULLIF(TRIM(rate_unit), '') IS NULL AND NULLIF(TRIM(default_unit), '') IS NULL
    ORDER BY name
  `);
  const names = (res?.rows || []).map((row) => row.name);
  if (names.length === 0) return [];
  return [`No unit set: ${names.length} active product(s) open in oz on the job form (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', ...' : ''}).`];
}

async function loadChemAndStockLines(conn, today) {
  const lines = [];
  const negRes = await conn.raw(`
    SELECT COUNT(*)::int AS cnt FROM products_catalog WHERE active = true AND COALESCE(inventory_on_hand, 0) < 0
  `);
  const negCnt = num(negRes?.rows?.[0]?.cnt);
  if (negCnt > 0) lines.push(`Negative stock: ${negCnt} active product(s) below 0.`);
  lines.push(...await loadNoUnitLines(conn));
  const chemRes = await conn.raw(`
    SELECT COUNT(DISTINCT sr.id)::int AS total,
           COUNT(DISTINCT sp.service_record_id)::int AS logged
    FROM service_records sr
    LEFT JOIN service_products sp ON sp.service_record_id = sr.id
    WHERE sr.service_date >= ?::date - INTERVAL '7 days' AND sr.status = 'completed'
  `, [today]);
  const cTotal = num(chemRes?.rows?.[0]?.total);
  const cLogged = num(chemRes?.rows?.[0]?.logged);
  if (cTotal > 0) {
    lines.push(`Chemical logging (7d): ${cLogged}/${cTotal} completed stops (${Math.round((cLogged / cTotal) * 100)}%).`);
  }
  return lines;
}

async function checkFridaySupplies(conn, nowDate) {
  return { items: [], meta: { lines: await loadChemAndStockLines(conn, etDateString(nowDate)) } };
}

async function checkFridayBellAdsHygiene(conn, nowDate) {
  const noisyRes = await conn.raw(`
    SELECT category, COUNT(*)::int AS cnt
    FROM notifications
    WHERE recipient_type = 'admin'
      AND done_by = 'quiet-72h'
      AND done_at >= NOW() - INTERVAL '7 days'
    GROUP BY category ORDER BY cnt DESC LIMIT 3
  `);
  const noisy = noisyRes?.rows || [];
  const line = noisy.length > 0
    ? `Top quiet-72h expired bells (7d): ${noisy.map((r) => `${r.category} (${r.cnt})`).join(', ')}.`
    : 'Top quiet-72h expired bells (7d): none.';
  return { items: [], meta: { lines: [line, await fridayAdLine(conn, nowDate)] } };
}

// Plans whose first visit carries no recurring_pattern (2026-12-21: a customer's Confirm answered 500 on one). A first
// visit still upcoming is left out: the prepaid seeder marks it only once it is finished (annual-prepay-renewals.js
// markFinishedPlanRoot), and moves work meanwhile, so nobody has anything to do.
async function checkUnmarkedPlanRoots(conn, nowDate) {
  const res = await conn.raw(`
    SELECT r.id, c.first_name, c.last_name, MIN(ss.scheduled_date) AS next_date, MIN(ss.service_type) AS service_type,
           (COUNT(*) OVER ())::int AS total
    FROM scheduled_services ss
    JOIN scheduled_services r ON r.id = ss.recurring_parent_id
    JOIN customers c ON c.id = ss.customer_id
    WHERE ss.is_recurring IS TRUE
      AND ss.scheduled_date >= ?
      AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped')
      AND NULLIF(TRIM(r.recurring_pattern), '') IS NULL
      AND COALESCE(r.status, 'pending') IN ('completed', 'cancelled', 'canceled', 'skipped', 'no_show', 'rescheduled')
    GROUP BY r.id, c.first_name, c.last_name
    ORDER BY MIN(ss.scheduled_date) ASC, r.id ASC LIMIT 10
  `, [etDateString(nowDate)]);
  const rows = res?.rows || [];
  const item = (key, title, detail) => ({ key, bucket: 'adam', title, detail, dollarImpact: 0, urgent48h: false, link: '/admin/dispatch' });
  const items = rows.map((r) => item(
    `plan-root-unmarked:${r.id}`,
    `Plan's first visit not marked: ${shortName(r.first_name, r.last_name)}`,
    `${r.service_type || 'Plan'}, next visit ${ymd(r.next_date).slice(5, 10)}: office cancel and extend refuse this plan`,
  ));
  const total = num(rows[0]?.total);
  if (total > rows.length) items.push(item(`plan-root-unmarked:total:${total}`, `${total} plans in all have a first visit not marked`, `The first ${rows.length} are listed`));
  return { items };
}

async function runMorningOpsChecks(conn, nowDate = new Date(), opts = {}) {
  let brief = null;
  let briefErr = null;
  try {
    brief = await loadOwnerExceptionBrief(conn, nowDate, { triageLookbackDays: URGENT_CALL_LOOKBACK_DAYS });
  } catch (err) {
    briefErr = err?.code || err?.name || 'query_failed';
  }
  const isFriday = opts.includeFriday ?? (etParts(nowDate).dayOfWeek === 5);
  const checks = [
    await runCheck('upcoming_prices', 'Upcoming visit prices & discounts', () => {
      if (briefErr) throw Object.assign(new Error('brief_failed'), { code: briefErr });
      return checkUpcomingPrices(conn, nowDate, brief);
    }),
    await runCheck('upcoming_intervals', 'Upcoming intervals & accepted quotes', () => checkUpcomingIntervals(conn, nowDate)),
    await runCheck('unmarked_plan_roots', "Plans whose first visit is not marked", () => checkUnmarkedPlanRoots(conn, nowDate)),
    await runCheck('churn_and_pins', 'Churned live state & 72h map pins', () => checkChurnAndPins(conn, nowDate)),
    await runCheck('yesterday_closeout', 'Yesterday closeout & billing', () => checkYesterdayCloseout(conn, nowDate)),
    await runCheck('declined_cards', 'Bills open after a failed card', () => checkDeclinedCards(conn)),
    await runCheck('autopay_never_tried', 'Late bills AutoPay never tried', () => checkAutopayNeverTried(conn, nowDate)),
    await runCheck('payments_and_quotes', 'Payments & unsent quote drafts', () => checkPaymentsAndQuotes(conn, nowDate)),
    await runCheck('parked_zelle_review', 'Parked Zelle payments to review', () => checkParkedZelleNotices(conn, nowDate)),
    await runCheck('holds_promises_comms', 'Holds, promises & text safety', () => {
      if (briefErr) throw Object.assign(new Error('brief_failed'), { code: briefErr });
      return checkHoldsPromisesComms(conn, nowDate, brief);
    }),
    await runCheck('agreed_not_booked', 'Agreed visits not booked', () => checkAgreedNotBooked(conn, nowDate)),
    await runCheck('ads_and_leads', 'Ad Filler & lead silence', () => checkAdsAndLeads(conn, nowDate)),
    await runCheck('ad_filler_running', 'Ad Filler campaigns paused in Google', () => checkAdFillerRunning(conn)),
    await runCheck('price_match_stores', 'Price Match stores with no price', () => checkPriceMatchStores(conn, nowDate)),
    await runCheck('paid_lead_waits', 'Paid ad leads waiting for a call back', () => checkPaidLeadWaits(conn, nowDate)),
    await runCheck('review_waits', 'Google reviews with no reply', () => checkReviewWaits(conn, nowDate)),
    await runCheck('review_reply_wording', 'Automatic Google reply wording', () => checkReviewReplyWording(conn, nowDate)),
    await runCheck('ai_spend_total', 'AI spend for the day', () => checkAiSpend(conn, nowDate)),
    await runCheck('spend_and_crons', 'AI spend & cron health', () => checkSpendAndCrons(conn, nowDate)),
    await runCheck('broken_lookups', 'Broken look-ups', () => checkBrokenLookups(conn)),
    await runCheck('report_stock', 'Service reports & stock', () => checkReportStock(conn, nowDate)),
    await runCheck('shelf_count', 'Weekly shelf count', () => checkShelfCount(conn, nowDate)),
    await runCheck('code_not_live', 'Finished code not live', () => checkCodeNotLive(nowDate)),
    await runCheck('unread_critical_bells', 'Unread critical bells (>3d)', () => checkUnreadCriticalBells(conn, nowDate)),
    ...await runAlertAuditChecks(conn, nowDate, runCheck),
    ...await runAgentAuditChecks(conn, nowDate, runCheck),
    ...await runNumberChecks(conn, nowDate, runCheck),
    await runCheck('matt_launch_watch', 'Matt launch watch (Jan 18 – Feb 14)', () => checkMattLaunchWatch(conn, nowDate)),
  ];
  if (isFriday) {
    checks.push(await runCheck('friday_supplies_audit', 'Friday supplies', () => checkFridaySupplies(conn, nowDate)));
    checks.push(await runCheck('friday_bell_ads_hygiene', 'Weekly bell & ads hygiene', () => checkFridayBellAdsHygiene(conn, nowDate)));
  }
  return { checks, isFriday };
}

module.exports = {
  MATT_WATCH_START,
  MATT_WATCH_END,
  shortName,
  runMorningOpsChecks,
  _private: {
    runCheck,
    checkUpcomingPrices,
    checkRouteFillSetting,
    checkYesterdayCloseout,
    checkUnmarkedPlanRoots,
    checkMattLaunchWatch,
    checkFridaySupplies,
    checkParkedZelleNotices,
    checkUnreadCriticalBells,
    checkPaymentsAndQuotes,
    checkBrokenLookups,
    checkSpendAndCrons,
    checkHoldsPromisesComms,
    mapBriefHoldsAndPromises,
    dedupeUrgentCalls,
    dedupeOverduePromises,
    displayPersonName,
    shortPayerName,
  },
};
