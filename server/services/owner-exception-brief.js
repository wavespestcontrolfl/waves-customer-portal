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
const { WAVES_KINDS, effectiveDueSql, staleAiRowSql, quietCallSql, isMissingName } = require('./call-commitments');
const { realName } = require('./admin-alert-names');
const { etDateString } = require('../utils/datetime-et');

const SAFE_SPOKEN_NAME_RE = /^[A-Za-z][A-Za-z'.-]*(?:\s+[A-Za-z][A-Za-z'.-]*){0,3}$/;

function safeSpokenCallerName(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 50 || !SAFE_SPOKEN_NAME_RE.test(s) || isMissingName(s)) return null;
  return s;
}

const URGENT_TRIAGE_REASONS = [
  'commercial_requires_quote',
  'prior_complaint_unresolved',
  'after_hours_emergency',
  'quote_promised',
];
const REAL_WAVES_PROMISE_KINDS = [...WAVES_KINDS];

const TRIAGE_REASON_LABELS = Object.freeze({
  commercial_requires_quote: 'Commercial quote needed',
  prior_complaint_unresolved: 'Unresolved customer complaint',
  after_hours_emergency: 'After-hours emergency call',
  quote_promised: 'Promised quote still open',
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

function buildTriageQuery(overdueCutoff, nowDate, triageLookbackDays) {
  const days = Number.isFinite(Number(triageLookbackDays)) && Number(triageLookbackDays) > 0
    ? Number(triageLookbackDays)
    : null;
  const lookback = days ? new Date(nowDate.getTime() - days * 24 * 60 * 60 * 1000) : null;
  const ageClause = lookback
    ? `AND (t.reason_code IN ('commercial_requires_quote', 'prior_complaint_unresolved') OR COALESCE(cl.created_at, t.created_at) >= ?)`
    : '';
  const bindings = lookback
    ? [URGENT_TRIAGE_REASONS, overdueCutoff, lookback]
    : [URGENT_TRIAGE_REASONS, overdueCutoff];
  const sql = `
    WITH base AS (
      SELECT DISTINCT ON ((t.reason_code = 'commercial_requires_quote'), COALESCE(t.call_log_id::text, 'row:' || t.id::text))
             t.id, t.call_log_id, t.reason_code, t.created_at,
             COALESCE(cl.created_at, t.created_at) AS call_at,
             COALESCE(t.related_customer_id, cl.customer_id) AS resolved_customer_id,
             c.first_name, c.last_name,
             NULLIF(TRIM(COALESCE(cl.ai_extraction_enriched #>> '{caller,name_full}', '')), '') AS extracted_caller_name,
             (t.reason_code = 'commercial_requires_quote') AS is_commercial,
             CASE t.reason_code WHEN 'after_hours_emergency' THEN 0 WHEN 'prior_complaint_unresolved' THEN 1 WHEN 'commercial_requires_quote' THEN 2 ELSE 3 END AS prio
      FROM triage_items t
      LEFT JOIN call_log cl ON cl.id = t.call_log_id
      LEFT JOIN customers c ON c.id = COALESCE(t.related_customer_id, cl.customer_id)
      WHERE t.status = 'open'
        AND t.reason_code = ANY(?::text[])
        AND (
          (t.reason_code = 'commercial_requires_quote' AND COALESCE(t.severity, 'blocking') <> 'advisory')
          OR (t.reason_code <> 'commercial_requires_quote' AND t.created_at <= ?)
        )
        AND NOT (t.reason_code = 'after_hours_emergency' AND COALESCE(t.severity, 'blocking') = 'advisory')
        ${ageClause}
      ORDER BY (t.reason_code = 'commercial_requires_quote'), COALESCE(t.call_log_id::text, 'row:' || t.id::text),
               CASE t.reason_code WHEN 'after_hours_emergency' THEN 0 WHEN 'prior_complaint_unresolved' THEN 1 WHEN 'commercial_requires_quote' THEN 2 ELSE 3 END,
               COALESCE(cl.created_at, t.created_at) DESC
    ),
    grouped AS (
      SELECT *,
             ROW_NUMBER() OVER (PARTITION BY is_commercial, COALESCE('cust:' || resolved_customer_id::text || ':' || reason_code, 'row:' || id::text) ORDER BY prio, call_at DESC) AS grp_rn,
             (COUNT(*) OVER (PARTITION BY is_commercial, COALESCE('cust:' || resolved_customer_id::text || ':' || reason_code, 'row:' || id::text)) - 1)::int AS extra_count
      FROM base
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY is_commercial ORDER BY prio, call_at DESC) AS section_rn
      FROM grouped WHERE grp_rn = 1
    )
    SELECT id, call_log_id, reason_code, created_at, call_at, resolved_customer_id, first_name, last_name, extracted_caller_name, extra_count
    FROM ranked
    WHERE section_rn <= ${MAX_LINES_PER_BUCKET}
    ORDER BY prio, call_at DESC
  `;
  return { sql, bindings };
}

function selectByCustomerGroup(rows, groupFn, limit) {
  const keys = new Set();
  const out = [];
  for (const row of rows) {
    const k = groupFn(row);
    if (!keys.has(k)) {
      if (keys.size >= limit) continue;
      keys.add(k);
    }
    out.push(row);
  }
  return out;
}

function selectUrgentCallsBySection(rows = [], limitPerSection = MAX_LINES_PER_BUCKET) {
  const groupFn = (r) => (r.resolved_customer_id ? `cust:${r.resolved_customer_id}:${r.reason_code}` : `row:${r.id}`);
  const commercial = selectByCustomerGroup(
    dedupeByCallId(rows.filter((r) => r.reason_code === 'commercial_requires_quote')),
    groupFn,
    limitPerSection,
  );
  const office = selectByCustomerGroup(
    dedupeByCallId(rows.filter((r) => r.reason_code !== 'commercial_requires_quote')),
    groupFn,
    limitPerSection,
  );
  const keep = new Set([...commercial, ...office]);
  return rows.filter((r) => keep.has(r));
}

async function loadOwnerExceptionBrief(conn, nowDate = new Date(), opts = {}) {
  const todayEt = etDateString(nowDate);
  const overdueCutoff = new Date(nowDate.getTime() - OVERDUE_HOURS * 60 * 60 * 1000);
  const promiseLookback = new Date(nowDate.getTime() - PROMISE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const dueExpr = effectiveDueSql('cc', 'cl');

  // 1. Live unbilled visit price fixes (1 latest pending proposal per visit, matching Phase 3 eligibility)
  const priceRes = await conn.raw(`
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
  `, [RULE_PRICE_FIX, todayEt]);

  // 2. Blocking commercial quotes & complaints (no age ceiling) + urgent triage calls (optional lookback)
  const triageQuery = buildTriageQuery(overdueCutoff, nowDate, opts.triageLookbackDays);
  const triageRes = await conn.raw(triageQuery.sql, triageQuery.bindings);

  // 3. Overdue real Waves promises (grouped per customer+kind in SQL before LIMIT so repeat promises never crowd out other customers)
  const promiseRes = await conn.raw(`
    WITH base AS (
      SELECT cc.id, cc.call_log_id, cc.kind, cc.created_at, (${dueExpr}) AS effective_due_at,
             COALESCE(cl.customer_id, cc.email_customer_id, sl.customer_id) AS resolved_customer_id,
             c.first_name, c.last_name,
             NULLIF(TRIM(COALESCE(cl.ai_extraction_enriched #>> '{caller,name_full}', '')), '') AS extracted_caller_name
      FROM call_commitments cc
      LEFT JOIN call_log cl ON cl.id = cc.call_log_id
      LEFT JOIN sms_log sl ON sl.id = cc.sms_log_id
      LEFT JOIN customers c ON c.id = COALESCE(cl.customer_id, cc.email_customer_id, sl.customer_id)
      WHERE cc.status = 'open' AND cc.party = 'waves' AND cc.kind = ANY(?::text[])
        AND NOT ${staleAiRowSql('cc')} AND ${quietCallSql('cl')} IS NOT TRUE
        AND (${dueExpr}) IS NOT NULL AND (${dueExpr}) <= ?
        AND (cc.snoozed_until IS NULL OR cc.snoozed_until <= ?)
        AND GREATEST(cc.created_at, (${dueExpr}), COALESCE(cc.snoozed_until, cc.created_at)) >= ?
    ),
    grouped AS (
      SELECT *,
             ROW_NUMBER() OVER (PARTITION BY COALESCE('cust:' || resolved_customer_id::text || ':' || kind, 'row:' || id::text) ORDER BY effective_due_at ASC) AS grp_rn,
             (COUNT(*) OVER (PARTITION BY COALESCE('cust:' || resolved_customer_id::text || ':' || kind, 'row:' || id::text)) - 1)::int AS extra_count
      FROM base
    )
    SELECT id, call_log_id, kind, created_at, effective_due_at, resolved_customer_id, first_name, last_name, extracted_caller_name, extra_count
    FROM grouped WHERE grp_rn = 1 ORDER BY effective_due_at ASC LIMIT ${MAX_LINES_PER_BUCKET}
  `, [REAL_WAVES_PROMISE_KINDS, nowDate, nowDate, promiseLookback]);

  // 4. Pending SMS learning-loop prompt-fix proposals
  const patchRes = await conn.raw(`SELECT COUNT(*)::int AS cnt FROM sms_patch_proposals WHERE status = 'pending'`);

  return {
    priceSummary: summarizePriceProposals(priceRes?.rows || []),
    urgentCalls: selectUrgentCallsBySection(triageRes?.rows || [], MAX_LINES_PER_BUCKET),
    overduePromises: selectByCustomerGroup(
      promiseRes?.rows || [],
      (p) => (p.resolved_customer_id ? `cust:${p.resolved_customer_id}:${p.kind}` : `row:${p.id}`),
      MAX_LINES_PER_BUCKET,
    ),
    pendingPromptFixes: Number(patchRes?.rows?.[0]?.cnt || 0),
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

function formatBriefWho(row) {
  const full = realName(row);
  if (full) return full;
  const spoken = safeSpokenCallerName(row?.extracted_caller_name);
  return spoken ? `${spoken} (caller said)` : '';
}

function buildBriefEntries(brief) {
  const entries = [];
  if (brief.priceSummary?.totalCount > 0) entries.push(formatPriceEntry(brief.priceSummary));
  for (const c of brief.urgentCalls || []) {
    const who = formatBriefWho(c);
    entries.push({
      label: who ? `Urgent call (${who})` : 'Urgent call',
      body: `${TRIAGE_REASON_LABELS[c.reason_code] || 'Urgent call follow-up'}. Open Communications for details.`,
    });
  }
  for (const p of brief.overduePromises || []) {
    const who = formatBriefWho(p);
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
  REAL_WAVES_PROMISE_KINDS,
  TRIAGE_REASON_LABELS,
  PROMISE_KIND_LABELS,
  summarizePriceProposals,
  dedupeByCallId,
  safeSpokenCallerName,
  loadOwnerExceptionBrief,
  renderOwnerExceptionSection,
};
