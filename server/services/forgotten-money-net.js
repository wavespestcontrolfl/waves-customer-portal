'use strict';

/**
 * Daily Forgotten-Money Net ($0/mo, read-only SQL truth + one daily admin bell).
 *
 * Surfaces three revenue/service leaks directly on the admin Schedule page
 * (`GET /api/admin/schedule/forgotten-money`) and in one daily morning bell:
 *   1. Unclosed `on_site` past visits (started by a tech, never completed/billed).
 *   2. Dropped confirmed phone bookings (V2 confirmed call with no matching visit).
 *   3. Forgotten promised phone quotes (>24h old with no delivered estimate and no
 *      matching-line booking after the call; draft estimates still count as unsent).
 *
 * Zero customer messages, zero paid API calls, zero migrations, no GATE_*.
 * Kill switch for the daily bell: FORGOTTEN_MONEY_DAILY_BELL=off (read in scheduler.js).
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isInternalTestContact } = require('./internal-test-customers');
const { firstDeliveryEvidenceMs } = require('./self-serve-estimates');
const { lineOfV2Category, lineOfServiceName, linesOfServiceName } = require('./call-estimate-service-match');
const { v2PrimaryLabelForCategory } = require('../utils/lead-service-interest');
const { etDateString, parseETDateTime, formatETDayDate } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');

const KEY_PREFIX = 'forgotten-money-daily:';
const ALERT_CATEGORY = 'billing';
const ALERT_AREA = 'Schedule';
const SCHEDULE_LINK = '/admin/dispatch?tab=schedule';
const CALL_LOOKBACK_DAYS = 14;
const QUOTE_GRACE_HOURS = 24;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
const DETAIL_LIMIT = 6;
const REPLACED_NOTE = "Replaced by today's forgotten-money list";
const CLEARED_NOTE = 'Cleared — no open forgotten-money items';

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
  const parts = [firstName, lastName].map((s) => String(s || '').trim()).filter(Boolean);
  return parts.length ? parts.join(' ') : fallback;
}

// Bell detail uses first name + last initial only (never exposes full names, phones, or emails).
function shortName(firstName, lastName, fallback = 'Caller') {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  if (first && last) return `${first} ${last[0].toUpperCase()}.`;
  return first || fallback;
}

function callEndMsOf(row) {
  const durMs = Math.max(0, Number(row.duration_seconds) || 0) * 1000;
  if (row.bridged_at) return new Date(row.bridged_at).getTime() + durMs;
  const createdMs = new Date(row.created_at).getTime();
  return String(row.direction || '').toLowerCase() === 'inbound' ? createdMs + durMs : createdMs;
}

function askedLineOf(v2) {
  const sr = v2?.service_request || {};
  return lineOfV2Category(sr.primary_service_category) || lineOfServiceName(sr.specific_service_name) || null;
}

function estimateLinesOf(estimate) {
  const lines = new Set();
  const data = parseJson(estimate.estimate_data) || {};
  const fromServiceType = linesOfServiceName(data.service_type || data.serviceType);
  fromServiceType.forEach((l) => lines.add(l));
  const rawItems = Array.isArray(data.line_items) ? data.line_items : (Array.isArray(data.items) ? data.items : []);
  for (const item of rawItems) {
    linesOfServiceName(item?.name || item?.description || item?.service_type).forEach((l) => lines.add(l));
  }
  return lines;
}

function estimateCoversCall(estimate, call, callEndMs, askedLine) {
  const deliveredMs = firstDeliveryEvidenceMs(estimate);
  if (deliveredMs == null || deliveredMs <= callEndMs) return false;
  const data = parseJson(estimate.estimate_data) || {};
  const directCallId = data?.estimatorEngine?.callLogId;
  if (directCallId && String(directCallId) === String(call.id)) return true;
  if (!call.customer_id || String(estimate.customer_id) !== String(call.customer_id)) return false;
  if (!askedLine) return true;
  const estLines = estimateLinesOf(estimate);
  return estLines.size === 0 || estLines.has(askedLine);
}

function visitCoversQuoteCall(visit, call, callEndMs, askedLine) {
  if (!call.customer_id || String(visit.customer_id) !== String(call.customer_id)) return false;
  if (String(visit.status || '').toLowerCase() === 'cancelled') return false;
  const createdMs = new Date(visit.created_at).getTime();
  if (!Number.isFinite(createdMs) || createdMs < callEndMs - 2 * 3600 * 1000) return false;
  if (!askedLine) return true;
  const visitLines = linesOfServiceName(visit.service_type);
  return visitLines.length === 0 || visitLines.includes(askedLine);
}

function formatMoney(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return '$0';
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function shortDateEt(ymd) {
  if (!ymd) return '';
  const d = parseETDateTime(`${String(ymd).slice(0, 10)}T12:00:00`);
  return Number.isNaN(d.getTime()) ? String(ymd).slice(0, 10) : formatETDayDate(d).replace(/^\w+, /, '');
}

async function loadStuckOnSite(conn, todayEt, limit) {
  const rows = await conn('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.status', 'on_site')
    .where('s.scheduled_date', '<', todayEt)
    .whereNull('c.deleted_at')
    .whereNotExists(function paidInvoice() {
      this.select(1).from('invoices as i')
        .whereRaw('i.scheduled_service_id = s.id')
        .where('i.status', 'paid');
    })
    .orderBy('s.scheduled_date', 'desc')
    .orderBy('s.id', 'asc')
    .select(
      's.id', 's.customer_id', 's.scheduled_date', 's.service_type', 's.estimated_price',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
      conn.raw("(SELECT i.status FROM invoices i WHERE i.scheduled_service_id = s.id AND i.status <> 'void' ORDER BY i.created_at DESC LIMIT 1) as invoice_status"),
    );

  const real = rows.filter((r) => !isInternalTestContact({
    customerId: r.customer_id, firstName: r.first_name, lastName: r.last_name, email: r.email, phone: r.phone,
  }));

  let totalEstimatedUsd = 0;
  for (const r of real) {
    const p = Number(r.estimated_price);
    if (Number.isFinite(p) && p > 0) totalEstimatedUsd += p;
  }
  totalEstimatedUsd = Math.round(totalEstimatedUsd * 100) / 100;

  const items = real.slice(0, limit).map((r) => {
    const dt = dateOnlyString(r.scheduled_date) || String(r.scheduled_date || '').slice(0, 10);
    const price = r.estimated_price != null && Number.isFinite(Number(r.estimated_price))
      ? Math.round(Number(r.estimated_price) * 100) / 100 : null;
    return {
      id: r.id,
      customerId: r.customer_id || null,
      customerName: fullDisplayName(r.first_name, r.last_name, 'Customer'),
      shortName: shortName(r.first_name, r.last_name, 'Customer'),
      scheduledDate: dt,
      serviceType: r.service_type || 'Visit',
      estimatedPrice: price,
      invoiceStatus: r.invoice_status || null,
      link: `/admin/dispatch?tab=schedule&date=${encodeURIComponent(dt)}&appointment=${encodeURIComponent(r.id)}`,
    };
  });

  return { totalCount: real.length, totalEstimatedUsd, items };
}

async function loadDroppedBookings(conn, since, limit) {
  const rows = await whereNotSandboxCall(conn('call_log as cl'))
    .leftJoin('customers as c', 'c.id', 'cl.customer_id')
    .where('cl.created_at', '>=', since)
    .where('cl.v2_extraction_status', 'valid')
    .whereRaw("COALESCE(cl.processing_status, '') NOT IN ('spam', 'voicemail')")
    .whereRaw("COALESCE(cl.ai_extraction_enriched->'meta'->>'is_spam', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched->'meta'->>'is_voicemail', 'false') <> 'true'")
    .whereRaw("cl.ai_extraction_enriched->'scheduling'->>'status' = 'confirmed'")
    .whereRaw("cl.metadata->>'held_visit_dismissed_at' IS NULL")
    .whereNotExists(function linkedVisit() {
      this.select(1).from('scheduled_services as ss')
        .whereRaw('ss.source_call_log_id = cl.id')
        .whereRaw("COALESCE(ss.status, '') <> 'cancelled'");
    })
    .whereNotExists(function sameCustomerVisit() {
      this.select(1).from('scheduled_services as ss')
        .whereNotNull('cl.customer_id')
        .whereRaw('ss.customer_id = cl.customer_id')
        .whereRaw("COALESCE(ss.status, '') <> 'cancelled'")
        .whereRaw("ss.created_at >= cl.created_at - INTERVAL '2 hours'");
    })
    .whereNotExists(function humanDismissed() {
      this.select(1).from('triage_items as ti')
        .whereRaw('ti.call_log_id = cl.id')
        .whereIn('ti.reason_code', ['auto_booking_skipped_after_approval', 'not_confirmed', 'address_unverified', 'address_unverifiable'])
        .where('ti.resolution_source', 'human')
        .whereIn('ti.status', ['resolved', 'dismissed']);
    })
    .orderBy('cl.created_at', 'desc')
    .select(
      'cl.id', 'cl.customer_id', 'cl.created_at', 'cl.from_phone', 'cl.to_phone', 'cl.direction',
      'cl.ai_extraction_enriched',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
    );

  const real = rows.filter((r) => {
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

  const items = real.slice(0, limit).map((r) => {
    const v2 = parseJson(r.ai_extraction_enriched) || {};
    const first = r.first_name || v2.caller?.first_name || '';
    const last = r.last_name || v2.caller?.last_name || '';
    return {
      callLogId: r.id,
      customerId: r.customer_id || null,
      callerName: fullDisplayName(first, last, 'Caller'),
      shortName: shortName(first, last, 'Caller'),
      callAt: r.created_at,
      serviceName: formatServiceLabel(v2.service_request?.specific_service_name, v2.service_request?.primary_service_category, 'Service'),
      confirmedStartAt: v2.scheduling?.confirmed_start_at || null,
      link: `/admin/communications#tab=calls&call=${encodeURIComponent(r.id)}`,
    };
  });

  return { totalCount: real.length, items };
}

function isRealCallerRow(r) {
  const v2 = parseJson(r.ai_extraction_enriched) || {};
  const phone = String(r.direction || '').startsWith('outbound') ? r.to_phone : r.from_phone;
  return !isInternalTestContact({
    customerId: r.customer_id,
    firstName: r.first_name || v2.caller?.first_name,
    lastName: r.last_name || v2.caller?.last_name,
    email: r.email || v2.caller?.email,
    phone: r.phone || phone,
  });
}

function hasRecentDraftEstimate(estimates, r) {
  if (!r.customer_id) return false;
  const minMs = new Date(r.created_at).getTime() - 2 * 3600 * 1000;
  return estimates.some((e) => (
    String(e.customer_id) === String(r.customer_id)
    && String(e.status || '').toLowerCase() === 'draft'
    && new Date(e.created_at).getTime() >= minMs
  ));
}

function toForgottenQuoteItem(r, estimates) {
  const v2 = parseJson(r.ai_extraction_enriched) || {};
  const first = r.first_name || v2.caller?.first_name || '';
  const last = r.last_name || v2.caller?.last_name || '';
  return {
    callLogId: r.id,
    customerId: r.customer_id || null,
    callerName: fullDisplayName(first, last, 'Caller'),
    shortName: shortName(first, last, 'Caller'),
    callAt: r.created_at,
    serviceCategory: v2.service_request?.primary_service_category || null,
    serviceName: formatServiceLabel(v2.service_request?.specific_service_name, v2.service_request?.primary_service_category, 'Quote'),
    hasDraftEstimate: hasRecentDraftEstimate(estimates, r),
    link: `/admin/communications#tab=calls&call=${encodeURIComponent(r.id)}`,
  };
}

async function loadForgottenQuotes(conn, since, before, limit) {
  const candidates = await whereNotSandboxCall(conn('call_log as cl'))
    .leftJoin('customers as c', 'c.id', 'cl.customer_id')
    .where('cl.created_at', '>=', since)
    .where('cl.created_at', '<=', before)
    .where('cl.v2_extraction_status', 'valid')
    .whereRaw("COALESCE(cl.processing_status, '') NOT IN ('spam', 'voicemail')")
    .whereRaw("COALESCE(cl.ai_extraction_enriched->'meta'->>'is_spam', 'false') <> 'true'")
    .whereRaw("COALESCE(cl.ai_extraction_enriched->'meta'->>'is_voicemail', 'false') <> 'true'")
    .whereRaw("cl.ai_extraction_enriched->'service_request'->>'quote_promised' = 'true'")
    .whereNotExists(function humanHandled() {
      this.select(1).from('triage_items as ti')
        .whereRaw('ti.call_log_id = cl.id')
        .where('ti.reason_code', 'quote_promised')
        .where('ti.resolution_source', 'human')
        .whereIn('ti.status', ['resolved', 'dismissed']);
    })
    .orderBy('cl.created_at', 'desc')
    .select(
      'cl.id', 'cl.customer_id', 'cl.created_at', 'cl.bridged_at', 'cl.duration_seconds',
      'cl.direction', 'cl.from_phone', 'cl.to_phone', 'cl.ai_extraction_enriched',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
    );

  const filtered = candidates.filter(isRealCallerRow);
  if (!filtered.length) return { totalCount: 0, items: [] };

  const custIds = [...new Set(filtered.map((r) => r.customer_id).filter(Boolean))];
  const [estimates, visits] = custIds.length
    ? await Promise.all([
      conn('estimates').whereIn('customer_id', custIds).whereNull('archived_at')
        .select('id', 'customer_id', 'status', 'source', 'created_at', 'sent_at', 'viewed_at', 'accepted_at', 'estimate_data'),
      conn('scheduled_services').whereIn('customer_id', custIds)
        .where('created_at', '>=', new Date(since.getTime() - 2 * 3600 * 1000))
        .whereRaw("COALESCE(status, '') <> 'cancelled'")
        .select('id', 'customer_id', 'service_type', 'status', 'created_at'),
    ])
    : [[], []];

  const owed = filtered
    .filter((r) => {
      const callEndMs = callEndMsOf(r);
      const askedLine = askedLineOf(parseJson(r.ai_extraction_enriched) || {});
      return !estimates.some((e) => estimateCoversCall(e, r, callEndMs, askedLine))
        && !visits.some((v) => visitCoversQuoteCall(v, r, callEndMs, askedLine));
    })
    .map((r) => toForgottenQuoteItem(r, estimates));

  return { totalCount: owed.length, items: owed.slice(0, limit) };
}

/**
 * Compute the complete Forgotten-Money Net snapshot (used by Schedule API and daily bell).
 */
async function getForgottenMoneySnapshot({ conn = defaultDb, now = new Date(), limit = DEFAULT_LIMIT } = {}) {
  const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || DEFAULT_LIMIT));
  const todayEt = etDateString(now);
  const callSince = new Date(now.getTime() - CALL_LOOKBACK_DAYS * 24 * 3600 * 1000);
  const quoteBefore = new Date(now.getTime() - QUOTE_GRACE_HOURS * 3600 * 1000);

  const [stuckOnSite, droppedBookings, forgottenQuotes] = await Promise.all([
    loadStuckOnSite(conn, todayEt, safeLimit),
    loadDroppedBookings(conn, callSince, safeLimit),
    loadForgottenQuotes(conn, callSince, quoteBefore, safeLimit),
  ]);

  const totalCount = stuckOnSite.totalCount + droppedBookings.totalCount + forgottenQuotes.totalCount;
  return {
    asOfDateEt: todayEt,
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

  const action = `review ${snapshot.totalCount} open ${snapshot.totalCount === 1 ? 'item' : 'items'} on Schedule`;
  if (`${ALERT_AREA} — ${action}`.length > MAX_HEADLINE_CHARS) {
    throw new Error('forgotten money bell headline too long');
  }
  const rawWhy = `${parts.join('; ')}.`;
  const why = rawWhy.length <= MAX_WHY_CHARS ? rawWhy : `${cutAtWord(rawWhy.replace(/\.$/, ''), MAX_WHY_CHARS - 1)}.`;

  const lines = [`Daily forgotten-money list for ${shortDateEt(snapshot.asOfDateEt)} (read-only; nothing texted or billed):`];
  if (stuckOnSiteCount) {
    const shown = snapshot.stuckOnSite.slice(0, DETAIL_LIMIT)
      .map((r) => `${r.shortName} (${shortDateEt(r.scheduledDate)}, ${r.serviceType}${r.estimatedPrice ? `, ${formatMoney(r.estimatedPrice)}` : ''})`);
    const more = stuckOnSiteCount > shown.length ? ` +${stuckOnSiteCount - shown.length} more` : '';
    lines.push(`Unclosed on-site visits (${stuckOnSiteCount}, ${formatMoney(stuckOnSiteUsd)}): ${shown.join('; ')}${more}.`);
  }
  if (droppedBookingsCount) {
    const shown = snapshot.droppedBookings.slice(0, DETAIL_LIMIT)
      .map((r) => `${r.shortName} (${r.serviceName})`);
    const more = droppedBookingsCount > shown.length ? ` +${droppedBookingsCount - shown.length} more` : '';
    lines.push(`Dropped confirmed phone bookings (${droppedBookingsCount}): ${shown.join('; ')}${more}.`);
  }
  if (forgottenQuotesCount) {
    const shown = snapshot.forgottenQuotes.slice(0, DETAIL_LIMIT)
      .map((r) => `${r.shortName} (${r.serviceName}${r.hasDraftEstimate ? ', draft unsent' : ''})`);
    const more = forgottenQuotesCount > shown.length ? ` +${forgottenQuotesCount - shown.length} more` : '';
    lines.push(`Forgotten phone quotes >24h (${forgottenQuotesCount}): ${shown.join('; ')}${more}.`);
  }
  lines.push(`Open Schedule: ${SCHEDULE_LINK}`);

  return {
    spec: {
      area: ALERT_AREA,
      action,
      why,
      severity: 'needs-you',
      link: SCHEDULE_LINK,
      subject: { type: 'check', id: 'forgotten-money-daily' },
      doneWhen: 'reviewed',
      who: 'person',
    },
    detail: lines.join('\n'),
  };
}

async function closePriorBells(conn, now, keepKey, resolution) {
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, KEY_PREFIX)).filter((k) => !keepKey || k < keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, 'replaced', { now, resolution })) || 0;
}

/**
 * Daily 7:25 AM ET cron entry point. Quiet when zero items exist.
 */
async function runForgottenMoneyBell({ conn = defaultDb, now = new Date(), alertFn = raiseAdminAlert } = {}) {
  const snapshot = await getForgottenMoneySnapshot({ conn, now, limit: DEFAULT_LIMIT });
  if (snapshot.totalCount === 0) {
    await closePriorBells(conn, now, null, CLEARED_NOTE);
    logger.info(`[forgotten-money-net] ${snapshot.asOfDateEt}: 0 items (clean)`);
    return { total: 0, outcome: 'clean' };
  }

  const { spec, detail } = buildDailyBellSpec(snapshot);
  const dedupeKey = `${KEY_PREFIX}${snapshot.asOfDateEt}`;
  const result = await alertFn(ALERT_CATEGORY, spec, {
    dedupeKey,
    bell: true,
    detail,
    metadata: {
      forgottenMoneyDaily: true,
      dateEt: snapshot.asOfDateEt,
      summary: snapshot.summary,
    },
  });
  if (!result) throw new Error('forgotten money daily bell was not written');

  let outcome = 'raised';
  if (result.suppressed) outcome = 'suppressed';
  else if (result.deduped) outcome = 'unchanged';

  if (outcome !== 'suppressed') await closePriorBells(conn, now, dedupeKey, REPLACED_NOTE);
  logger.info(`[forgotten-money-net] ${snapshot.asOfDateEt}: ${snapshot.totalCount} item(s) (${outcome})`);
  return { total: snapshot.totalCount, summary: snapshot.summary, outcome };
}

module.exports = {
  getForgottenMoneySnapshot,
  runForgottenMoneyBell,
  KEY_PREFIX,
  _private: {
    askedLineOf,
    estimateCoversCall,
    visitCoversQuoteCall,
    buildDailyBellSpec,
    shortName,
    formatMoney,
    callEndMsOf,
  },
};
