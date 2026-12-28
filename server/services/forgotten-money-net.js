'use strict';

/**
 * Daily Forgotten-Money Net ($0/mo, read-only SQL truth + one daily admin bell).
 *
 * Surfaces three revenue/service leaks in the admin Schedule follow-ups list
 * (`GET /api/admin/schedule/forgotten-money`) and in one daily morning bell:
 *   1. Unclosed `on_site` past visits (started by a tech, never completed/billed).
 *   2. Dropped confirmed phone bookings (reuses call-booking-miss-watchdog.js).
 *   3. Forgotten promised phone quotes >24h (reuses call-commitments.js open
 *      send_estimate rows + promised-estimate-watcher.js unkept legacy promises).
 *
 * Zero customer messages, zero paid API calls, zero migrations, no GATE_*.
 * Kill switch for the daily bell: FORGOTTEN_MONEY_DAILY_BELL=off (read in scheduler.js).
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { isEnabled } = require('../config/feature-gates');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isInternalTestContact } = require('./internal-test-customers');
const { v2PrimaryLabelForCategory } = require('../utils/lead-service-interest');
const { etDateString, parseETDateTime, formatETDayDate } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const {
  computeBookingMisses,
  classifyOpenBookingMiss,
  loadNamesakeAccounts,
  loadBookingRows,
  officeClosedCall,
  LIVE_DECISION_SELECT,
} = require('./call-booking-miss-watchdog');
const { stampCustomerLeft } = require('./customer-stages');
const { AGREED_ONE_TIME_JOB_ALERT_PREFIX } = require('./call-one-time-job');
const { askedServiceLinesRequired, estimateServiceLines, linesOfServiceName, serviceLinesConflict } = require('./call-estimate-service-match');
const { listOpenCommitments, pagerRows } = require('./call-commitments');
const { _private: { loadUnkeptPromises } } = require('./promised-estimate-watcher');

const KEY_PREFIX = 'forgotten-money-daily:';
const ALERT_CATEGORY = 'billing';
const ALERT_AREA = 'Schedule';
const CALL_LOOKBACK_DAYS = 14;
const QUOTE_GRACE_HOURS = 24;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;
const DETAIL_LIMIT = 6;
const COMMITMENT_PAGE_SIZE = 200;
const COMMITMENT_MAX_PAGES = 10;
const REPLACED_NOTE = "Replaced by today's forgotten-money list";
const CLEARED_NOTE = 'Cleared — no open forgotten-money items';

// Canonical direct, service-record, completion-packet and linked same-day jobs visit -> invoice link.
const VISIT_INVOICE_LINK_SQL = `(i.scheduled_service_id = s.id
  OR EXISTS (SELECT 1 FROM service_records sr WHERE sr.scheduled_service_id = s.id AND i.service_record_id = sr.id)
  OR EXISTS (SELECT 1 FROM visit_completion_packet_items pm2 WHERE pm2.invoice_id = i.id AND pm2.scheduled_service_id = s.id)
  OR EXISTS (SELECT 1 FROM linked_day_jobs ldj WHERE ldj.invoice_id = i.id AND ldj.scheduled_service_id = s.id))`;

function parseJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function formatServiceLabel(specificName, primaryCategory, fallback = 'Service') {
  const specific = String(specificName || '').trim();
  if (specific) return specific;
  const cat = String(primaryCategory || '').trim();
  if (!cat) return fallback;
  return v2PrimaryLabelForCategory(cat) || cat.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function fullDisplayName(firstName, lastName, fallback = 'Caller') {
  const parts = [firstName, lastName].map((v) => String(v || '').trim()).filter(Boolean);
  return parts.length ? parts.join(' ') : fallback;
}

function shortName(firstName, lastName, fallback = 'Caller') {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  if (!first) return fallback;
  return last ? `${first} ${last[0].toUpperCase()}.` : first;
}

function shortFromFull(fullName, fallback = 'Caller') {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : parts[0];
}

function formatMoney(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return '$0';
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function shortDateEt(ymd) {
  const iso = dateOnlyString(ymd);
  if (!iso) return '';
  const d = parseETDateTime(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) ? iso : formatETDayDate(d).replace(/^\w+, /, '');
}

async function loadStuckOnSite(conn, todayEt, limit, offset = 0) {
  const rows = await conn('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.status', 'on_site')
    .where('s.scheduled_date', '<', todayEt)
    .whereNull('c.deleted_at')
    .whereNotExists(function paidInvoice() {
      this.select(1).from('invoices as i')
        .whereRaw(VISIT_INVOICE_LINK_SQL)
        .whereIn('i.status', ['paid', 'prepaid']);
    })
    .orderBy('s.scheduled_date', 'desc')
    .orderBy('s.id', 'desc')
    .select(
      's.id', 's.customer_id', 's.scheduled_date', 's.service_type', 's.estimated_price',
      's.prepaid_amount', 's.prepaid_method', 's.annual_prepay_term_id',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
      conn.raw(`(SELECT i.status FROM invoices i WHERE ${VISIT_INVOICE_LINK_SQL} AND i.status <> 'void' ORDER BY i.created_at DESC LIMIT 1) AS invoice_status`),
    );

  const real = rows.filter((r) => !isInternalTestContact({
    customerId: r.customer_id,
    firstName: r.first_name,
    lastName: r.last_name,
    email: r.email,
    phone: r.phone,
  }));

  const outstandingOf = (r) => {
    if (r.annual_prepay_term_id || r.prepaid_method === 'annual_prepay') return 0;
    const gross = Number(r.estimated_price) || 0;
    const prepaid = Math.max(0, Number(r.prepaid_amount) || 0);
    return Math.round(Math.max(0, gross - prepaid) * 100) / 100;
  };

  const totalEstimatedUsd = Math.round(
    real.reduce((sum, r) => sum + outstandingOf(r), 0) * 100,
  ) / 100;

  const items = real.slice(offset, offset + limit).map((r) => {
    const dateStr = dateOnlyString(r.scheduled_date);
    return {
      id: r.id,
      customerId: r.customer_id || null,
      customerName: fullDisplayName(r.first_name, r.last_name, 'Customer'),
      shortName: shortName(r.first_name, r.last_name, 'Customer'),
      scheduledDate: dateStr,
      serviceType: r.service_type || 'Visit',
      estimatedPrice: outstandingOf(r),
      invoiceStatus: r.invoice_status || null,
      link: `/admin/dispatch?tab=schedule&date=${encodeURIComponent(dateStr || todayEt)}&appointment=${encodeURIComponent(r.id)}`,
    };
  });

  return { totalCount: real.length, totalEstimatedUsd, items };
}

async function loadTriageByCall(conn, callIds) {
  const byCall = new Map();
  if (!callIds.length) return byCall;
  const rows = await conn('triage_items')
    .whereIn('call_log_id', callIds)
    .select('id', 'call_log_id', 'reason_code', 'status', 'resolution_source', 'resolution_rule', 'created_at');
  for (const r of rows) {
    const key = String(r.call_log_id);
    if (!byCall.has(key)) byCall.set(key, []);
    byCall.get(key).push(r);
  }
  return byCall;
}

async function loadAgreedJobTaskCallIds(conn, callIds) {
  const ids = new Set();
  if (!callIds.length) return ids;
  const keys = callIds.map((id) => `${AGREED_ONE_TIME_JOB_ALERT_PREFIX}${id}`);
  const rows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ANY(?)", [keys])
    .select(conn.raw("metadata->>'dedupeKey' AS dedupe_key"));
  for (const r of rows) {
    const k = String(r.dedupe_key || '');
    if (k.startsWith(AGREED_ONE_TIME_JOB_ALERT_PREFIX)) {
      ids.add(k.slice(AGREED_ONE_TIME_JOB_ALERT_PREFIX.length));
    }
  }
  return ids;
}

async function loadDroppedBookings(conn, callSince, now, limit, offset = 0) {
  const scanned = await whereNotSandboxCall(conn('call_log'))
    .leftJoin('customers as c', 'c.id', 'call_log.customer_id')
    .where('call_log.created_at', '>=', callSince)
    .where('call_log.v2_extraction_status', 'valid')
    .whereRaw("call_log.processing_status IS NOT NULL AND call_log.processing_status <> 'processing'")
    .whereNotNull('call_log.ai_extraction_enriched')
    .whereRaw("call_log.ai_extraction_enriched::text LIKE '%confirmed_start_at%'")
    .select(
      'call_log.id', 'call_log.twilio_call_sid', 'call_log.customer_id', 'call_log.direction', 'call_log.created_at',
      'call_log.from_phone', 'call_log.to_phone', 'call_log.ai_extraction_enriched',
      'call_log.processing_status', 'call_log.processing_started_at',
      conn.raw(LIVE_DECISION_SELECT),
      'call_log.metadata', 'call_log.duration_seconds', 'call_log.recording_duration_seconds', 'call_log.bridged_at',
      conn.raw("call_log.metadata->'held_visit_dismissed'->>'at' AS held_visit_dismissed_at"),
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
    );

  await stampCustomerLeft(conn, scanned);
  const calls = scanned.filter((r) => {
    if (r.held_visit_dismissed_at || r.customer_left_at) return false;
    const v2 = parseJson(r.ai_extraction_enriched) || {};
    const phone = String(r.direction || '').startsWith('outbound') ? r.to_phone : r.from_phone;
    return !isInternalTestContact({
      customerId: r.customer_id,
      firstName: r.first_name || v2.caller?.first_name,
      lastName: r.last_name || v2.caller?.last_name,
      email: r.email || v2.caller?.email,
      phone: r.phone || phone,
    });
  });

  const provisional = computeBookingMisses(calls, [], { now });
  if (!provisional.length) return { totalCount: 0, items: [] };

  const callIds = provisional.map((m) => m.call.id);
  const { namesakes } = await loadNamesakeAccounts(provisional, conn);
  const [bookedRows, triageByCall, officeTaskCallIds] = await Promise.all([
    loadBookingRows(provisional, namesakes, conn),
    loadTriageByCall(conn, callIds),
    loadAgreedJobTaskCallIds(conn, callIds),
  ]);

  const openMisses = computeBookingMisses(calls, bookedRows, { now, namesakes }).filter((m) => {
    const cid = String(m.call.id);
    if (officeTaskCallIds.has(cid)) return false;
    if (officeClosedCall(triageByCall.get(cid) || [])) return false;
    const { verdict } = classifyOpenBookingMiss(m.call, m.slot, bookedRows, [], { now, namesakes });
    // Keep only truly unbooked calls; booked_other_day already has a live visit on Schedule.
    return verdict === 'still_missed';
  });

  const items = openMisses
    .sort((a, b) => (new Date(b.call.created_at) - new Date(a.call.created_at)) || String(b.call.id).localeCompare(String(a.call.id)))
    .slice(offset, offset + limit)
    .map(({ call: r, slot }) => {
      const v2 = parseJson(r.ai_extraction_enriched) || {};
      const first = r.first_name || v2.caller?.first_name || '';
      const last = r.last_name || v2.caller?.last_name || '';
      return {
        callLogId: r.id,
        customerId: r.customer_id || null,
        callerName: fullDisplayName(first, last, 'Caller'),
        shortName: shortName(first, last, 'Caller'),
        callAt: r.created_at,
        serviceName: formatServiceLabel(
          slot.service || v2.service_request?.specific_service_name,
          v2.service_request?.primary_service_category,
          'Service',
        ),
        confirmedStartAt: v2.scheduling?.confirmed_start_at || null,
        link: `/admin/communications#tab=calls&call=${encodeURIComponent(r.id)}`,
      };
    });

  return { totalCount: openMisses.length, items };
}

function inQuoteWindow(ts, minMs, maxMs) {
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) && ms >= minMs && ms <= maxMs;
}

async function listAllOpenEstimateCommitments(conn, callSince, now) {
  if (!isEnabled('callCommitments')) return [];
  const all = [];
  for (let page = 0; page < COMMITMENT_MAX_PAGES; page += 1) {
    const batch = await listOpenCommitments(conn, {
      party: 'waves',
      kind: 'send_estimate',
      activeSince: callSince,
      limit: COMMITMENT_PAGE_SIZE,
      offset: page * COMMITMENT_PAGE_SIZE,
      includeHints: false,
      prepare: false,
      now,
    });
    if (!Array.isArray(batch) || !batch.length) break;
    all.push(...batch);
    if (batch.length < COMMITMENT_PAGE_SIZE) break;
  }
  return all;
}

function isEligibleCommitmentQuote(r, minMs, maxMs, now) {
  if (!r.overdue) return false;
  if (!inQuoteWindow(r.call_started_at || r.created_at, minMs, maxMs)) return false;
  if (r.snoozed_until && new Date(r.snoozed_until) > now) return false;
  const contactPhone = r.phone || (String(r.direction || '').startsWith('outbound') ? r.to_phone : r.from_phone);
  return !isInternalTestContact({
    customerId: r.customer_id,
    firstName: r.customer_first_name,
    lastName: r.customer_last_name,
    phone: contactPhone,
  });
}

function collectCommitmentQuotes(rows, { minMs, maxMs, now }) {
  const byCallId = new Map();
  for (const r of pagerRows(rows || [])) {
    if (!isEligibleCommitmentQuote(r, minMs, maxMs, now)) continue;
    const callKey = String(r.call_log_id);
    if (byCallId.has(callKey)) continue;
    byCallId.set(callKey, {
      callLogId: r.call_log_id,
      customerId: r.customer_id || null,
      callerName: fullDisplayName(r.customer_first_name, r.customer_last_name, 'Caller'),
      shortName: shortName(r.customer_first_name, r.customer_last_name, 'Caller'),
      callAt: r.call_started_at || r.created_at,
      serviceName: String(r.description || r.summary || '').trim() || 'Quote',
      askedLines: null,
      link: `/admin/communications#tab=calls&call=${encodeURIComponent(r.call_log_id)}`,
    });
  }
  return byCallId;
}

async function mergeLegacyQuotes(conn, legacyRows, byCallId, { minMs, maxMs }) {
  const legacyFiltered = (legacyRows || []).filter((r) => (
    inQuoteWindow(r.created_at, minMs, maxMs)
    && !byCallId.has(String(r.id))
    && !isInternalTestContact({ customerId: r.customer_id, firstName: r.customer_name, phone: r.from_phone })
  ));
  if (!legacyFiltered.length) return;
  const legacyTriage = await loadTriageByCall(conn, legacyFiltered.map((r) => r.id));
  for (const r of legacyFiltered) {
    const quoteCards = (legacyTriage.get(String(r.id)) || []).filter((t) => t.reason_code === 'quote_promised');
    if (officeClosedCall(quoteCards)) continue;
    const callerName = String(r.customer_name || '').trim() || 'Caller';
    byCallId.set(String(r.id), {
      callLogId: r.id,
      customerId: r.customer_id || null,
      callerName,
      shortName: shortFromFull(callerName, 'Caller'),
      callAt: r.created_at,
      serviceName: 'Quote',
      askedLines: r.asked_source ? askedServiceLinesRequired(r.asked_source) : null,
      link: `/admin/communications#tab=calls&call=${encodeURIComponent(r.id)}`,
    });
  }
}

async function loadCandidateDrafts(conn, pageItems, since) {
  const customerIds = [...new Set(pageItems.map((p) => p.customerId).filter(Boolean))];
  const callIds = pageItems.map((p) => String(p.callLogId));
  if (!customerIds.length && !callIds.length) return [];
  return conn('estimates')
    .whereNull('archived_at')
    .where('status', 'draft')
    .where('created_at', '>=', since)
    .where(function draftOwner() {
      if (callIds.length) this.whereRaw("estimate_data #>> '{estimatorEngine,callLogId}' = ANY(?)", [callIds]);
      if (customerIds.length) this.orWhereIn('customer_id', customerIds);
    })
    .select('id', 'customer_id', 'created_at', 'service_interest', 'estimate_data', 'pricing_authority');
}

async function enrichAskedLinesForPage(conn, pageItems) {
  const missingIds = pageItems.filter((p) => !p.askedLines?.length && p.callLogId).map((p) => p.callLogId);
  if (!missingIds.length) return;
  const rows = await conn('call_log')
    .whereIn('id', missingIds)
    .select('id', 'ai_extraction_enriched');
  const byId = new Map(rows.map((r) => [String(r.id), r.ai_extraction_enriched]));
  for (const item of pageItems) {
    if (item.askedLines?.length) continue;
    const v2 = byId.get(String(item.callLogId));
    const fromV2 = v2 ? askedServiceLinesRequired(v2) : [];
    item.askedLines = fromV2.length ? fromV2 : linesOfServiceName(item.serviceName);
  }
}

function draftMatchesQuoteItem(draft, item) {
  const draftMs = new Date(draft.created_at).getTime();
  const callMs = new Date(item.callAt).getTime();
  if (!Number.isFinite(draftMs) || !Number.isFinite(callMs) || draftMs < callMs) return false;
  const data = parseJson(draft.estimate_data) || {};
  if (data?.estimatorEngine?.callLogId && String(data.estimatorEngine.callLogId) === String(item.callLogId)) {
    return true;
  }
  if (!item.customerId || String(draft.customer_id) !== String(item.customerId)) return false;
  // Require a known asked service line before attributing a customer-level draft.
  if (!item.askedLines?.length) return false;
  return !serviceLinesConflict(item.askedLines, estimateServiceLines(draft));
}

async function loadForgottenQuotes(conn, callSince, quoteBefore, now, limit, offset = 0) {
  const [commitmentRows, legacyRows] = await Promise.all([
    listAllOpenEstimateCommitments(conn, callSince, now),
    loadUnkeptPromises(conn, { limit: null, includeAskedSource: true, since: callSince }),
  ]);

  const windowBounds = { minMs: callSince.getTime(), maxMs: quoteBefore.getTime(), now };
  const byCallId = collectCommitmentQuotes(commitmentRows, windowBounds);
  await mergeLegacyQuotes(conn, legacyRows, byCallId, windowBounds);

  const ordered = [...byCallId.values()].sort(
    (a, b) => (new Date(b.callAt) - new Date(a.callAt)) || String(b.callLogId).localeCompare(String(a.callLogId)),
  );
  const page = ordered.slice(offset, offset + limit);
  const [drafts] = await Promise.all([
    loadCandidateDrafts(conn, page, callSince),
    enrichAskedLinesForPage(conn, page),
  ]);
  return {
    totalCount: ordered.length,
    items: page.map(({ askedLines, ...item }) => ({
      ...item,
      hasDraftEstimate: drafts.some((d) => draftMatchesQuoteItem(d, { ...item, askedLines })),
    })),
  };
}

/**
 * Compute the complete Forgotten-Money Net snapshot (used by Schedule API and daily bell).
 */
async function getForgottenMoneySnapshot({ conn = defaultDb, now = new Date(), limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const todayEt = etDateString(now);
  const callSince = new Date(now.getTime() - CALL_LOOKBACK_DAYS * 24 * 3600 * 1000);
  const quoteBefore = new Date(now.getTime() - QUOTE_GRACE_HOURS * 3600 * 1000);

  const [stuckOnSite, droppedBookings, forgottenQuotes] = await Promise.all([
    loadStuckOnSite(conn, todayEt, safeLimit, safeOffset),
    loadDroppedBookings(conn, callSince, now, safeLimit, safeOffset),
    loadForgottenQuotes(conn, callSince, quoteBefore, now, safeLimit, safeOffset),
  ]);

  const totalCount = stuckOnSite.totalCount + droppedBookings.totalCount + forgottenQuotes.totalCount;
  return {
    asOfDateEt: todayEt,
    limit: safeLimit,
    offset: safeOffset,
    totalCount,
    summary: {
      stuckOnSiteCount: stuckOnSite.totalCount,
      stuckOnSiteUsd: stuckOnSite.totalEstimatedUsd,
      droppedBookingsCount: droppedBookings.totalCount,
      forgottenQuotesCount: forgottenQuotes.totalCount,
    },
    stuckOnSite: stuckOnSite.items,
    droppedBookings: droppedBookings.items,
    forgottenQuotes: forgottenQuotes.items,
  };
}

function buildDailyBellSpec(snapshot) {
  const { stuckOnSiteCount, stuckOnSiteUsd, droppedBookingsCount, forgottenQuotesCount } = snapshot.summary;
  const parts = [];
  if (stuckOnSiteCount) parts.push(`${stuckOnSiteCount} unclosed on-site (${formatMoney(stuckOnSiteUsd)})`);
  if (droppedBookingsCount) parts.push(`${droppedBookingsCount} dropped phone ${droppedBookingsCount === 1 ? 'booking' : 'bookings'}`);
  if (forgottenQuotesCount) parts.push(`${forgottenQuotesCount} unsent ${forgottenQuotesCount === 1 ? 'quote' : 'quotes'} >24h`);

  const action = `review ${snapshot.totalCount} open ${snapshot.totalCount === 1 ? 'follow-up' : 'follow-ups'}`;
  if (`${ALERT_AREA} — ${action}`.length > MAX_HEADLINE_CHARS) {
    throw new Error('forgotten money bell headline too long');
  }
  const rawWhy = parts.join('; ');
  const why = rawWhy.length <= MAX_WHY_CHARS ? rawWhy : `${cutAtWord(rawWhy, MAX_WHY_CHARS - 1)}…`;

  const lines = [
    `Daily forgotten-money list as of ${shortDateEt(snapshot.asOfDateEt)}.`,
    ...parts.map((p) => `- ${p}`),
  ];
  for (const v of snapshot.stuckOnSite.slice(0, DETAIL_LIMIT)) {
    lines.push(`- Unclosed on-site: ${v.shortName} (${shortDateEt(v.scheduledDate)}, ${formatMoney(v.estimatedPrice)})`);
  }
  for (const b of snapshot.droppedBookings.slice(0, DETAIL_LIMIT)) {
    lines.push(`- Dropped booking: ${b.shortName} (${b.serviceName})`);
  }
  for (const q of snapshot.forgottenQuotes.slice(0, DETAIL_LIMIT)) {
    lines.push(`- Unsent quote: ${q.shortName} (${q.serviceName}${q.hasDraftEstimate ? ', draft unsent' : ''})`);
  }

  return {
    spec: {
      area: ALERT_AREA,
      action,
      why,
      severity: 'needs-you',
      link: '/admin/dispatch?tab=schedule&view=follow-ups',
      subject: { type: 'check', id: 'forgotten-money-daily' },
      doneWhen: 'reviewed',
      who: 'person',
    },
    detail: lines.join('\n'),
  };
}

async function closePriorKeys(conn, now, keepKey, status, resolution) {
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, KEY_PREFIX))
    .filter((k) => !keepKey || k < keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, status, { now, resolution })) || 0;
}

/**
 * Daily morning admin bell entry point. Quiet when nothing is open; closes
 * any standing forgotten-money row once the list clears.
 */
async function runForgottenMoneyBell({ conn = defaultDb, now = new Date(), raise = raiseAdminAlert } = {}) {
  const snapshot = await getForgottenMoneySnapshot({ conn, now, limit: DETAIL_LIMIT });
  const dedupeKey = `${KEY_PREFIX}${snapshot.asOfDateEt}`;

  if (snapshot.totalCount === 0) {
    const closed = await closePriorKeys(conn, now, null, 'cleared', CLEARED_NOTE);
    logger.info(`[forgotten-money-net] ${snapshot.asOfDateEt}: 0 items (clean)`);
    return { dateEt: snapshot.asOfDateEt, total: 0, outcome: 'clean', closed };
  }

  const { spec, detail } = buildDailyBellSpec(snapshot);
  const created = await raise(ALERT_CATEGORY, spec, {
    dedupeKey,
    detail,
    bell: true,
    metadata: {
      as_of_date_et: snapshot.asOfDateEt,
      ...snapshot.summary,
    },
  });
  if (!created || (created.id == null && !created.suppressed)) {
    throw new Error(`[forgotten-money-net] notification insert failed for ${dedupeKey}`);
  }
  // Preserve prior open alerts if the replacement was suppressed.
  const closed = created.suppressed ? 0 : await closePriorKeys(conn, now, dedupeKey, 'replaced', REPLACED_NOTE);
  const outcome = created.deduped ? 'deduped' : (created.suppressed ? 'silenced' : 'raised');
  logger.info(`[forgotten-money-net] ${snapshot.asOfDateEt}: ${snapshot.totalCount} item(s) (${outcome})`);
  return { dateEt: snapshot.asOfDateEt, total: snapshot.totalCount, outcome, closed };
}

module.exports = {
  getForgottenMoneySnapshot,
  runForgottenMoneyBell,
  _private: {
    KEY_PREFIX,
    CALL_LOOKBACK_DAYS,
    QUOTE_GRACE_HOURS,
    VISIT_INVOICE_LINK_SQL,
    buildDailyBellSpec,
    draftMatchesQuoteItem,
    formatMoney,
    formatServiceLabel,
  },
};
