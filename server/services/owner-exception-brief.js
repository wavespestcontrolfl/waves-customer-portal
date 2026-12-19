'use strict';

/**
 * Read-Only "Needs Adam" Owner Exception Brief (owner 2026-12-04, Option 1).
 *
 * Surfaces only owner-level exceptions (gate codes excluded):
 *   1. Unbilled live visit price mismatches (> $0.05) + missing base price.
 *   2. Blocking commercial quotes (no age ceiling) & >24h urgent triage (1 per call_id).
 *   3. Overdue real Waves promises (shared WAVES_KINDS + effectiveDueSql + staleAiRowSql).
 *   4. Pending SMS learning-loop prompt-fix count for Terminal Owner Queue.
 *
 * Strictly read-only: zero signed tokens, zero customer comms, zero free-text summaries
 * or descriptions (prevents gate/access codes from ever leaking into email).
 */
const { RULE_PRICE_FIX, PENNY_ROUNDING_TOLERANCE_CENTS } = require('./data-hygiene/integrity-phase3');
const { WAVES_KINDS, effectiveDueSql, staleAiRowSql, quietCallSql } = require('./call-commitments');
const { loadUnpinnedUpcomingBookedVisits } = require('./geocode-review-alert');
const { etDateString } = require('../utils/datetime-et');

const URGENT_TRIAGE_REASONS = [
  'commercial_requires_quote',
  'prior_complaint_unresolved',
  'after_hours_emergency',
  'cancellation_request',
  'quote_promised',
];
const REAL_WAVES_PROMISE_KINDS = [...WAVES_KINDS];

const TRIAGE_REASON_LABELS = Object.freeze({
  commercial_requires_quote: 'Commercial quote needed',
  prior_complaint_unresolved: 'Unresolved customer complaint',
  after_hours_emergency: 'After-hours emergency call',
  cancellation_request: 'Cancellation request still open',
  quote_promised: 'Promised quote still open',
});

const HUMAN_HOLD_TRIAGE_REASONS = Object.freeze([
  'prior_complaint_unresolved',
  'after_hours_emergency',
  'cancellation_request',
  'commercial_requires_quote',
]);

const HUMAN_HOLD_LABELS = Object.freeze({
  prior_complaint_unresolved: 'Complaint or safety hold',
  after_hours_emergency: 'After-hours emergency hold',
  cancellation_request: 'Cancellation request',
  commercial_requires_quote: 'Commercial quote hold',
  unpinned_booked_visit: 'Booked visit missing map pin (next 72h)',
});

const PROMISE_KIND_LABELS = Object.freeze({
  send_estimate: 'Send estimate',
  send_appointment_confirmation: 'Send appointment confirmation',
  callback: 'Call customer back',
  send_report: 'Send service report',
  send_paperwork: 'Send paperwork',
  technician_follow_up: 'Technician follow-up',
  schedule_visit: 'Schedule visit',
  send_reschedule_link: 'Send reschedule link',
});

const OVERDUE_HOURS = 24;
const PROMISE_LOOKBACK_DAYS = 14;
const MAX_LINES_PER_BUCKET = 8;

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtMoney = (n) => `$${Number(n || 0).toFixed(2)}`;
const plural = (n, one, many) => (n === 1 ? one : many);

function parseJsonNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(typeof val === 'string' ? val.replace(/^"|"$/g, '') : val);
  return Number.isFinite(n) ? n : null;
}

function summarizePriceProposals(rows = []) {
  const tol = PENNY_ROUNDING_TOLERANCE_CENTS / 100;
  let underbilledCount = 0; let underbilledTotal = 0;
  let overbilledCount = 0; let overbilledTotal = 0;
  let missingPriceCount = 0; let missingPriceTotal = 0;
  const propertyIds = new Set();

  for (const r of rows) {
    const cur = parseJsonNum(r.current_value);
    const prop = parseJsonNum(r.proposed_value);
    if (prop == null || prop <= 0) continue;
    if (cur == null) {
      if (r.property_id) propertyIds.add(String(r.property_id));
      missingPriceCount += 1;
      missingPriceTotal = Math.round((missingPriceTotal + prop) * 100) / 100;
      continue;
    }
    const delta = Math.round((prop - cur) * 100) / 100;
    if (Math.abs(delta) <= tol) continue;
    if (r.property_id) propertyIds.add(String(r.property_id));
    if (delta > 0) {
      underbilledCount += 1;
      underbilledTotal = Math.round((underbilledTotal + delta) * 100) / 100;
    } else {
      overbilledCount += 1;
      overbilledTotal = Math.round((overbilledTotal + Math.abs(delta)) * 100) / 100;
    }
  }

  return {
    totalCount: underbilledCount + overbilledCount + missingPriceCount,
    propertyCount: propertyIds.size,
    underbilledCount,
    underbilledTotal,
    overbilledCount,
    overbilledTotal,
    missingPriceCount,
    missingPriceTotal,
  };
}

function dedupeByCallId(rows = [], keyField = 'call_log_id') {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const k = r[keyField] ? `call:${r[keyField]}` : `row:${r.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

function shortCustomerLabel(first, last) {
  const f = String(first || '').trim();
  const l = String(last || '').trim();
  if (!f && !l) return null;
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}

function formatHoldAge(createdAt, nowDate = new Date()) {
  const ms = nowDate.getTime() - new Date(createdAt).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return '<1h old';
  const hours = Math.floor(ms / 3600000);
  if (hours < 24) return `${Math.max(1, hours)}h old`;
  const days = Math.floor(hours / 24);
  return `${days}d old`;
}

function toHoldCandidate({ kind, customer, createdAt, ageLabel }) {
  const ts = createdAt ? new Date(createdAt).getTime() : NaN;
  if (!Number.isFinite(ts)) return null;
  return { kind, label: HUMAN_HOLD_LABELS[kind] || 'Human hold', customer: customer || null, createdAt, ageLabel, ts };
}

function pickOldestUnhandledHold({ triageRows = [], unpinnedVisits = [], nowDate = new Date() } = {}) {
  const triageCandidates = (triageRows || [])
    .filter((r) => HUMAN_HOLD_TRIAGE_REASONS.includes(r.reason_code))
    .map((r) => toHoldCandidate({
      kind: r.reason_code,
      customer: shortCustomerLabel(r.first_name, r.last_name),
      createdAt: r.created_at,
      ageLabel: formatHoldAge(r.created_at, nowDate),
    }));
  const pinCandidates = (unpinnedVisits || []).map((v) => {
    const anchor = v.createdAt || (v.scheduledDate ? `${v.scheduledDate}T12:00:00Z` : null);
    return toHoldCandidate({
      kind: 'unpinned_booked_visit',
      customer: v.name,
      createdAt: anchor,
      ageLabel: v.scheduledDate ? `for ${v.scheduledDate}` : formatHoldAge(anchor, nowDate),
    });
  });
  const candidates = [...triageCandidates, ...pinCandidates].filter(Boolean).sort((a, b) => a.ts - b.ts);
  if (!candidates.length) return null;
  const { ts: _ts, ...oldest } = candidates[0];
  return oldest;
}

const PRICE_PROPOSALS_SQL = `
  SELECT DISTINCT ON (p.resource_id)
         p.id, p.resource_id, p.current_value, p.proposed_value, ss.property_id
  FROM data_hygiene_proposals p
  JOIN scheduled_services ss ON ss.id = p.resource_id
  JOIN customers c ON c.id = ss.customer_id
  WHERE p.status = 'pending'
    AND p.rule_id = ?
    AND ss.scheduled_date >= ?
    AND c.active = true
    AND c.deleted_at IS NULL
    AND c.churned_at IS NULL
    AND COALESCE(ss.status, 'pending') NOT IN ('cancelled', 'canceled', 'completed', 'skipped', 'no_show', 'rescheduled')
    AND COALESCE(ss.is_callback, false) = false
    AND COALESCE(ss.followup_included, false) = false
    AND ss.prepaid_at IS NULL
    AND ss.annual_prepay_term_id IS NULL
    AND COALESCE(ss.prepaid_amount, 0) <= 0
    AND COALESCE(LOWER(c.billing_mode), '') NOT IN ('monthly', 'monthly_membership')
    AND ss.estimated_price IS NOT DISTINCT FROM NULLIF(p.current_value#>>'{}', '')::numeric
    AND NOT EXISTS (
      SELECT 1 FROM invoices i
      LEFT JOIN service_records sr ON sr.id = i.service_record_id
      WHERE (i.scheduled_service_id = ss.id OR sr.scheduled_service_id = ss.id)
        AND i.archived_at IS NULL
        AND COALESCE(i.status, '') NOT IN ('void', 'cancelled', 'canceled')
    )
  ORDER BY p.resource_id, p.created_at DESC, p.id DESC
`;

const URGENT_TRIAGE_SQL = `
  SELECT t.id, t.call_log_id, t.reason_code, t.created_at, c.first_name, c.last_name
  FROM triage_items t
  LEFT JOIN customers c ON c.id = t.related_customer_id
  WHERE t.status = 'open'
    AND t.reason_code = ANY(?::text[])
    AND (
      (t.reason_code = 'commercial_requires_quote' AND COALESCE(t.severity, 'blocking') <> 'advisory')
      OR (t.reason_code <> 'commercial_requires_quote' AND t.created_at <= ?)
    )
  ORDER BY CASE WHEN t.reason_code = 'commercial_requires_quote' THEN 0 ELSE 1 END, t.created_at ASC
  LIMIT 40
`;

const OLDEST_HUMAN_HOLD_SQL = `
  SELECT t.id, t.call_log_id, t.reason_code, t.created_at, c.first_name, c.last_name
  FROM triage_items t
  LEFT JOIN customers c ON c.id = t.related_customer_id
  WHERE t.status = 'open'
    AND t.reason_code = ANY(?::text[])
    AND (
      (t.reason_code = 'commercial_requires_quote' AND COALESCE(t.severity, 'blocking') <> 'advisory')
      OR (t.reason_code <> 'commercial_requires_quote' AND t.created_at <= ?)
    )
  ORDER BY t.created_at ASC, t.id ASC
  LIMIT 1
`;

async function readUnpinnedBookedVisits(conn, nowDate) {
  try {
    return await loadUnpinnedUpcomingBookedVisits(conn, nowDate);
  } catch {
    return [];
  }
}

async function loadOwnerExceptionBrief(conn, nowDate = new Date()) {
  const todayEt = etDateString(nowDate);
  const overdueCutoff = new Date(nowDate.getTime() - OVERDUE_HOURS * 60 * 60 * 1000);
  const promiseLookback = new Date(nowDate.getTime() - PROMISE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const dueExpr = effectiveDueSql('cc', 'cl');

  const priceRes = await conn.raw(PRICE_PROPOSALS_SQL, [RULE_PRICE_FIX, todayEt]);
  const triageRes = await conn.raw(URGENT_TRIAGE_SQL, [URGENT_TRIAGE_REASONS, overdueCutoff]);
  const promiseRes = await conn.raw(`
    SELECT cc.id, cc.call_log_id, cc.kind, cc.created_at, c.first_name, c.last_name
    FROM call_commitments cc
    LEFT JOIN call_log cl ON cl.id = cc.call_log_id
    LEFT JOIN customers c ON c.id = cl.customer_id
    WHERE cc.status = 'open'
      AND cc.party = 'waves'
      AND cc.kind = ANY(?::text[])
      AND NOT ${staleAiRowSql('cc')}
      AND ${quietCallSql('cl')} IS NOT TRUE
      AND (${dueExpr}) IS NOT NULL
      AND (${dueExpr}) <= ?
      AND (cc.snoozed_until IS NULL OR cc.snoozed_until <= ?)
      AND GREATEST(cc.created_at, (${dueExpr}), COALESCE(cc.snoozed_until, cc.created_at)) >= ?
    ORDER BY (${dueExpr}) ASC
    LIMIT 40
  `, [REAL_WAVES_PROMISE_KINDS, nowDate, nowDate, promiseLookback]);
  const patchRes = await conn.raw(`SELECT COUNT(*)::int AS cnt FROM sms_patch_proposals WHERE status = 'pending'`);
  const oldestHoldRes = await conn.raw(OLDEST_HUMAN_HOLD_SQL, [HUMAN_HOLD_TRIAGE_REASONS, overdueCutoff]);
  const unpinnedVisits = await readUnpinnedBookedVisits(conn, nowDate);

  return {
    priceSummary: summarizePriceProposals(priceRes?.rows || []),
    urgentCalls: dedupeByCallId(triageRes?.rows || []).slice(0, MAX_LINES_PER_BUCKET),
    overduePromises: (promiseRes?.rows || []).slice(0, MAX_LINES_PER_BUCKET),
    pendingPromptFixes: Number(patchRes?.rows?.[0]?.cnt || 0),
    oldestHold: pickOldestUnhandledHold({ triageRows: oldestHoldRes?.rows || [], unpinnedVisits, nowDate }),
  };
}

function formatPriceEntry(price) {
  const parts = [];
  if (price.underbilledCount > 0) parts.push(`${price.underbilledCount} underbilled (+${fmtMoney(price.underbilledTotal)})`);
  if (price.overbilledCount > 0) parts.push(`${price.overbilledCount} overbilled (-${fmtMoney(price.overbilledTotal)})`);
  if (price.missingPriceCount > 0) parts.push(`${price.missingPriceCount} missing base price (${fmtMoney(price.missingPriceTotal)} proposed)`);
  const propCount = price.propertyCount || price.totalCount;
  return {
    label: 'Money',
    body: `${price.totalCount} unbilled visit price ${plural(price.totalCount, 'fix', 'fixes')} across ${propCount} ${plural(propCount, 'property', 'properties')}: ${parts.join(', ')}. Review in Terminal Owner Queue.`,
  };
}

function buildBriefEntries(brief) {
  const entries = [];
  if (brief.oldestHold) {
    const who = brief.oldestHold.customer ? `, ${brief.oldestHold.customer}` : '';
    entries.push({
      label: 'Oldest unhandled hold',
      body: `${brief.oldestHold.label} (${brief.oldestHold.ageLabel}${who}). Open Communications or Schedule to handle.`,
    });
  }
  if (brief.priceSummary?.totalCount > 0) entries.push(formatPriceEntry(brief.priceSummary));
  for (const c of brief.urgentCalls || []) {
    const who = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
    entries.push({
      label: who ? `Urgent call (${who})` : 'Urgent call',
      body: `${TRIAGE_REASON_LABELS[c.reason_code] || 'Urgent call follow-up'}. Open Communications for details.`,
    });
  }
  for (const p of brief.overduePromises || []) {
    const who = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
    entries.push({
      label: who ? `Overdue promise (${who})` : 'Overdue promise',
      body: `${PROMISE_KIND_LABELS[p.kind] || 'Follow up on call promise'}. Open Communications for details.`,
    });
  }
  const promptFixes = Number(brief.pendingPromptFixes || 0);
  if (promptFixes > 0) {
    entries.push({
      label: 'SMS learning loop',
      body: `${promptFixes} prompt-fix ${plural(promptFixes, 'proposal', 'proposals')} waiting in Terminal Owner Queue.`,
    });
  }
  return entries;
}

function renderOwnerExceptionSection(brief, adminUrl = 'https://portal.wavespestcontrol.com') {
  if (!brief) return null;
  const entries = buildBriefEntries(brief);
  if (entries.length === 0) return null;
  const baseUrl = String(adminUrl || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');
  const text = [
    'Needs Adam (Read-Only Exceptions):',
    ...entries.map((e) => `- ${e.label}: ${e.body}`),
    `Portal triage (login required): ${baseUrl}/admin/communications`,
  ].join('\n');
  const html = [
    '<h3>Needs Adam (Read-Only Exceptions)</h3>',
    `<ul>${entries.map((e) => `<li><strong>${esc(e.label)}:</strong> ${esc(e.body)}</li>`).join('')}</ul>`,
    `<p style="font-size:12px;color:#475569;">Read-only summary. Handle price batches &amp; prompt fixes in Terminal Owner Queue, or open <a href="${esc(baseUrl)}/admin/communications">Communications</a> (login required).</p>`,
  ].join('\n');
  return { text, html, totalItems: entries.length };
}

module.exports = {
  URGENT_TRIAGE_REASONS,
  HUMAN_HOLD_TRIAGE_REASONS,
  REAL_WAVES_PROMISE_KINDS,
  TRIAGE_REASON_LABELS,
  PROMISE_KIND_LABELS,
  summarizePriceProposals,
  dedupeByCallId,
  pickOldestUnhandledHold,
  loadOwnerExceptionBrief,
  renderOwnerExceptionSection,
};
