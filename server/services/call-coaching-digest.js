'use strict';

/**
 * Admin-Only Weekly Sales & Compliance Coaching Digest (PR C2, $0.00 spend).
 *
 * Pure read-only DB aggregator summarizing weekly call-agent outcomes,
 * missed-quote / unbooked objections, competitor price mentions, and compliance
 * checklist gaps (missing email, missing address, risky-claim sound-check flags,
 * sanity-court advisories).
 *
 * Strictly ADMIN-ONLY JSON + plain-text summary — NEVER sends emails to staff
 * (honors owner ruling `weekly-email-approve-first-ruling.md`).
 */

const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { etDateString } = require('../utils/datetime-et');
const { extractAttributedCompetitorPrice } = require('./call-profile-enrichment');

const DIGEST_PAGE_SIZE = 500;

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function increment(map, key) {
  const k = String(key || '').trim();
  if (!k) return;
  map.set(k, (map.get(k) || 0) + 1);
}

function topEntries(map, limit = 8) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([label, count]) => ({ label, count }));
}

function recordCompetitorStats(competitors, v2) {
  const name = String(v2?.customer_history?.competitor_name || '').trim();
  if (!name) return;
  const key = name.toLowerCase();
  const entry = competitors.get(key) || { name, mentions: 0, pricesByUnit: new Map() };
  entry.mentions += 1;
  const compPrice = extractAttributedCompetitorPrice(v2);
  if (compPrice) {
    const unit = String(compPrice.unit || 'unspecified').trim().toLowerCase().replace(/^per_/, '') || 'unspecified';
    const list = entry.pricesByUnit.get(unit) || [];
    list.push(compPrice.amount_usd);
    entry.pricesByUnit.set(unit, list);
  }
  competitors.set(key, entry);
}

function recordUnbookedLeadMetrics(totals, objections, v2) {
  totals.unbooked_lead_calls += 1;
  const list = Array.isArray(v2?.sentiment_and_lead?.objections_raised)
    ? v2.sentiment_and_lead.objections_raised : [];
  for (const obj of list) increment(objections, obj);
}

function recordComplianceGaps(totals, v2, meta, isNewLead) {
  const email = String((v2.caller && v2.caller.email) || '').trim();
  const street = String((v2.property && v2.property.service_address && v2.property.service_address.street_line_1) || '').trim();
  if (isNewLead && !email) totals.missing_email_calls += 1;
  if (isNewLead && !street) totals.missing_address_calls += 1;
  const soundNote = meta.sound_check && meta.sound_check.note;
  if (soundNote && soundNote.risky_claim && soundNote.risky_claim.flag === true) totals.risky_claim_flags += 1;
  if (meta.sanity_court && meta.sanity_court.verdict === 'advisory') totals.sanity_court_advisories += 1;
}

function accumulateCallRow(totals, objections, competitors, row) {
  const v2 = parseJsonObject(row.ai_extraction_enriched);
  const meta = parseJsonObject(row.metadata);
  const v2Meta = v2.meta || {};
  if (v2Meta.is_spam === true || v2Meta.is_voicemail === true) return;
  totals.calls_reviewed += 1;
  // Count persisted booking outcomes (route_decisions.created_scheduled_service_id
  // or non-cancelled scheduled_services.source_call_log_id), NOT extracted
  // transcript confirmations that routing held or skipped.
  const booked = row.has_persisted_booking === true;
  const extractedConfirmed = Boolean(v2.scheduling && v2.scheduling.status === 'confirmed');
  const isNewLead = v2.call_nature === 'new_lead';
  if (booked) totals.booked_calls += 1;
  else if (extractedConfirmed) totals.extracted_confirmations_unbooked += 1;
  if (v2.service_request && v2.service_request.quote_promised === true) totals.quote_promised_calls += 1;
  if (isNewLead && !booked) recordUnbookedLeadMetrics(totals, objections, v2);
  recordComplianceGaps(totals, v2, meta, isNewLead);
  recordCompetitorStats(competitors, v2);
}

function formatCompetitorSummary(competitors) {
  return [...competitors.values()]
    .sort((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name))
    .slice(0, 10)
    .map((c) => {
      const pricesByUnit = {};
      for (const [unit, vals] of [...c.pricesByUnit.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        pricesByUnit[unit] = {
          count: vals.length,
          avg_usd: Math.round((vals.reduce((s, p) => s + p, 0) / vals.length) * 100) / 100,
        };
      }
      return { name: c.name, mentions: c.mentions, prices_by_unit: pricesByUnit };
    });
}

function summarizeCallsForCoachingDigest(rows, { windowStart, windowEnd } = {}) {
  const totals = {
    calls_reviewed: 0,
    booked_calls: 0,
    extracted_confirmations_unbooked: 0,
    quote_promised_calls: 0,
    unbooked_lead_calls: 0,
    missing_email_calls: 0,
    missing_address_calls: 0,
    risky_claim_flags: 0,
    sanity_court_advisories: 0,
  };
  const objections = new Map();
  const competitors = new Map();
  for (const row of (Array.isArray(rows) ? rows : [])) {
    accumulateCallRow(totals, objections, competitors, row);
  }
  return {
    admin_only: true,
    window_start_et: windowStart ? etDateString(windowStart) : null,
    window_end_et: windowEnd ? etDateString(windowEnd) : null,
    totals,
    top_unbooked_objections: topEntries(objections, 8),
    competitors: formatCompetitorSummary(competitors),
  };
}

async function buildWeeklyCallCoachingDigest(conn, { days = 7, now = new Date(), pageSize = DIGEST_PAGE_SIZE } = {}) {
  if (typeof conn !== 'function') {
    return summarizeCallsForCoachingDigest([], { windowStart: now, windowEnd: now });
  }
  const anchor = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const since = new Date(anchor.getTime() - Math.max(1, Number(days) || 7) * 24 * 3600 * 1000);
  const batchLimit = Math.min(1000, Math.max(1, Number(pageSize) || DIGEST_PAGE_SIZE));
  const allRows = [];
  let cursor = null;

  while (true) {
    let q = whereNotSandboxCall(conn('call_log'))
      .where('v2_extraction_status', 'valid')
      .where('created_at', '>=', since)
      .where('created_at', '<=', anchor)
      .whereNotIn('processing_status', ['spam', 'voicemail'])
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(batchLimit);
    if (cursor) {
      q = q.whereRaw('(created_at, id) > (?::timestamptz, ?)', [cursor.created_at, cursor.id]);
    }
    const batch = await q.select(
      'id',
      'created_at',
      'ai_extraction_enriched',
      'metadata',
      conn.raw('created_at::text as cursor_created_at'),
      conn.raw(
        "EXISTS (SELECT 1 FROM route_decisions rd WHERE rd.call_log_id = call_log.id AND rd.created_scheduled_service_id IS NOT NULL)"
        + " OR EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.source_call_log_id = call_log.id AND COALESCE(ss.status, '') <> 'cancelled')"
        + ' AS has_persisted_booking',
      ),
    );
    if (!Array.isArray(batch) || !batch.length) break;
    allRows.push(...batch);
    if (batch.length < batchLimit) break;
    const last = batch[batch.length - 1];
    cursor = { created_at: last.cursor_created_at || last.created_at, id: last.id };
  }

  return summarizeCallsForCoachingDigest(allRows, { windowStart: since, windowEnd: anchor });
}

module.exports = {
  summarizeCallsForCoachingDigest,
  buildWeeklyCallCoachingDigest,
};
