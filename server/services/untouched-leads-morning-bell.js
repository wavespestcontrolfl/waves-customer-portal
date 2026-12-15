'use strict';

/**
 * Daily Morning Untouched-Leads Bell (Mon-Sat >= 8:35 AM ET, $0, zero comms).
 * Bridges the 24h blind spot after lead-speed-sla closes digital leads as "aged
 * past 24h" and catches 1-14 day open leads across every channel with zero human
 * call, staff text, staff email, real quote handoff/acceptance, or live booked visit.
 *
 * Reuses lead-contact-sync.judgeLeads (humanOnlyCalls: true) for identity-safe
 * calls/texts/emails/visits and call-commitments.handedOffWithin for quotes.
 */

const db = require('../models/db');
const NotificationService = require('./notification-service');
const { etDateString, etParts } = require('../utils/datetime-et');
const { isInternalTestCustomerId, INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { excludeInternalTestLeads, waitingPersonKey } = require('./lead-waiting-queue');
const { composeAdminAlert, raiseAdminAlert, cutAtWord, breaksAlertRules, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { tidyName, fitAction, listWords } = require('./admin-alert-names');
const { stripEmoji } = require('../utils/strip-emoji');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');

const KEY_PREFIX = 'untouched-leads-morning';
const CLOSER_BY = 'untouched-leads-morning';
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PAGE_SIZE = 200;
const MAX_PAGES = 25;
const MORNING_WINDOW_START_MINUTES = 8 * 60 + 35;
const MORNING_WINDOW_END_MINUTES = 10 * 60;
const CANDIDATE_STATUSES = OPEN_LEAD_STATUSES;
const EXCLUDED_CALL_DISPOSITIONS = new Set([
  'spam_discarded', 'spam', 'wrong_number_closed', 'no_action_needed', 'booked', 'new_lead_booked',
]);
const SHARED_IDENTITY_SKIPS = new Set([
  'shared_phone', 'shared_email', 'multiple_open_leads_for_customer', 'reopened_by_person',
]);
const CHANNEL_LABELS = Object.freeze({
  website_quote: 'website quote', form: 'web form', call: 'call', voicemail: 'voicemail', email: 'email', sms: 'text',
});
const LEAD_COLS = Object.freeze([
  'id', 'first_name', 'last_name', 'phone', 'email', 'customer_id', 'estimate_id',
  'twilio_call_sid', 'lead_type', 'first_contact_channel', 'service_interest',
  'status', 'first_contact_at', 'created_at', 'deleted_at', 'converted_at',
]);

const asMs = (val) => { const ms = val ? new Date(val).getTime() : NaN; return Number.isFinite(ms) ? ms : NaN; };
const inboundAtOf = (lead) => lead?.first_contact_at || lead?.created_at || null;
const safeName = (raw, fallback) => {
  const cleaned = stripEmoji(tidyName(raw))
    .replace(/[!?[\]]+/g, ' ').replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  return cleaned && !breaksAlertRules(cleaned) ? cleaned : fallback;
};
const displayName = (lead) => safeName([lead?.first_name, lead?.last_name].filter(Boolean).join(' ').trim(), 'Unnamed lead');
const channelLabel = (lead) => (String(lead?.lead_type || '').toLowerCase() === 'voicemail'
  ? 'voicemail' : (CHANNEL_LABELS[String(lead?.first_contact_channel || '').toLowerCase()] || 'lead'));
const formatAgeDays = (inboundAt, now) => {
  const hrs = Math.max(24, Math.round((now.getTime() - asMs(inboundAt)) / 3600000));
  return hrs < 48 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
};

function isExcludedCall(callRow) {
  if (!callRow) return false;
  if (String(callRow.source || '').toLowerCase().includes('sandbox')) return true;
  if (EXCLUDED_CALL_DISPOSITIONS.has(String(callRow.disposition || '').toLowerCase())) return true;
  return String(callRow.answered_by || '').toLowerCase() === 'human' && String(callRow.status || '').toLowerCase() === 'completed';
}

function isCandidateRow(lead, callLogBySid, now) {
  if (!lead || lead.deleted_at || lead.converted_at) return false;
  if (!CANDIDATE_STATUSES.includes(String(lead.status || '').toLowerCase())) return false;
  if (isInternalTestCustomerId(lead.customer_id)) return false;
  const full = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim().toLowerCase();
  if (full && INTERNAL_TEST_CUSTOMERS.includes(full)) return false;
  const inboundMs = asMs(inboundAtOf(lead));
  const nowMs = now.getTime();
  if (!Number.isFinite(inboundMs) || inboundMs > nowMs - MIN_AGE_MS || inboundMs < nowMs - MAX_AGE_MS) return false;
  const callRow = lead.twilio_call_sid && callLogBySid instanceof Map ? callLogBySid.get(String(lead.twilio_call_sid)) : null;
  return !isExcludedCall(callRow);
}

async function loadAllCandidateLeadRows(conn, now) {
  const minFloor = new Date(now.getTime() - MAX_AGE_MS);
  const maxFloor = new Date(now.getTime() - MIN_AGE_MS);
  const all = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = conn('leads').whereIn('status', CANDIDATE_STATUSES).whereNull('deleted_at').whereNull('converted_at')
      .whereRaw('COALESCE(first_contact_at, created_at) >= ?', [minFloor])
      .whereRaw('COALESCE(first_contact_at, created_at) <= ?', [maxFloor])
      .orderByRaw('COALESCE(first_contact_at, created_at) asc, id asc')
      .limit(PAGE_SIZE);
    if (cursor) query.whereRaw('(COALESCE(first_contact_at, created_at), id) > (?::timestamptz, ?::uuid)', [cursor.at, cursor.id]);
    const rows = await excludeInternalTestLeads(query, conn)
      .select([...LEAD_COLS, conn.raw('COALESCE(first_contact_at, created_at)::text as cursor_at')]);
    if (!Array.isArray(rows) || !rows.length) break;
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
    const last = rows[rows.length - 1];
    cursor = { at: last.cursor_at || inboundAtOf(last), id: last.id };
  }
  return all;
}

async function loadCallLogDispositions(conn, leads) {
  const sids = [...new Set((leads || []).map((l) => l?.twilio_call_sid).filter(Boolean).map(String))];
  if (!sids.length) return new Map();
  const rows = await conn('call_log').whereIn('twilio_call_sid', sids)
    .select('twilio_call_sid', 'disposition', 'source', 'answered_by', 'status');
  return new Map((rows || []).map((r) => [String(r.twilio_call_sid), r]));
}

function maxMsByKey(rows, keyFn, msFn) {
  const out = new Map();
  for (const row of rows || []) {
    const key = keyFn(row);
    const ms = msFn(row);
    if (key && Number.isFinite(ms) && ms > 0) out.set(key, Math.max(out.get(key) || 0, ms));
  }
  return out;
}

async function loadCustomerBookingsAndQuotes(conn, leads) {
  const customerIds = [...new Set(leads.map((l) => l.customer_id).filter(Boolean).map(String))];
  const estimateIds = [...new Set(leads.map((l) => l.estimate_id).filter(Boolean).map(String))];
  const leadIds = [...new Set(leads.map((l) => l.id).filter(Boolean).map(String))];
  const earliestMs = Math.min(...leads.map((l) => asMs(inboundAtOf(l))).filter(Number.isFinite));
  if (!Number.isFinite(earliestMs)) return { bookedByCustomer: new Map(), directQuoteById: new Map(), quoteByLeadId: new Map(), customerQuotes: new Map() };
  const earliest = new Date(earliestMs);
  const { whereLiveBooking } = require('./admin-alert-relevance');
  const { handedOffWithin, whereEstimateOwnedByAny, ESTIMATE_OWNER_SQL, HANDOFF_COLS, latestHandoffAt } = require('./call-commitments');
  const handoffMs = (row) => latestHandoffAt(row)?.getTime() || 0;

  const [visits, directQuotes, leadQuotes, ownedQuotes] = await Promise.all([
    customerIds.length
      ? whereLiveBooking(conn('scheduled_services').whereIn('customer_id', customerIds))
        .where('created_at', '>', earliest).select('customer_id', 'created_at')
      : [],
    estimateIds.length
      ? handedOffWithin(conn('estimates').whereIn('estimates.id', estimateIds), earliest)
        .select(...HANDOFF_COLS(conn), conn.raw(`${ESTIMATE_OWNER_SQL} as owner_customer_id`))
      : [],
    leadIds.length
      ? handedOffWithin(conn('estimates').whereRaw("estimates.estimate_data->>'lead_id' = ANY(?)", [leadIds]), earliest)
        .select(...HANDOFF_COLS(conn), conn.raw("estimates.estimate_data->>'lead_id' as linked_lead_id"), conn.raw(`${ESTIMATE_OWNER_SQL} as owner_customer_id`))
      : [],
    customerIds.length
      ? whereEstimateOwnedByAny(
        handedOffWithin(conn('estimates'), earliest),
        customerIds,
      ).select(...HANDOFF_COLS(conn), conn.raw(`${ESTIMATE_OWNER_SQL} as owner_customer_id`))
      : [],
  ]);
  const indexOwned = (rows, keyFn) => {
    const out = new Map();
    for (const q of rows || []) {
      const key = keyFn(q);
      const ms = handoffMs(q);
      if (!key || ms <= 0) continue;
      const prev = out.get(key);
      if (!prev || ms > prev.ms) out.set(key, { ms, ownerCustomerId: q.owner_customer_id ? String(q.owner_customer_id) : null });
    }
    return out;
  };
  return {
    bookedByCustomer: maxMsByKey(visits, (v) => (v.customer_id ? String(v.customer_id) : null), (v) => asMs(v.created_at)),
    directQuoteById: indexOwned(directQuotes, (q) => (q?.id ? String(q.id) : null)),
    quoteByLeadId: indexOwned(leadQuotes, (q) => (q?.linked_lead_id ? String(q.linked_lead_id) : null)),
    customerQuotes: maxMsByKey(ownedQuotes, (q) => (q?.owner_customer_id ? String(q.owner_customer_id) : null), handoffMs),
  };
}

async function loadSharedCustomerEmails(conn, sharedLeads, earliest) {
  const { personSentFilter, emailCustomerLink, extractEmailAddresses } = require('./email/email-customer-link');
  const addrs = [...new Set(sharedLeads.flatMap((l) => extractEmailAddresses(l.email || '')))];
  if (!addrs.length) return [];
  const recipientText = "LOWER(CONCAT_WS(',', er.to_address, er.cc_address, er.bcc_address))";
  const rows = await conn('emails as er').whereRaw(personSentFilter('er')).where('er.received_at', '>', earliest)
    .whereRaw(`EXISTS (SELECT 1 FROM unnest(?::text[]) AS a(addr) WHERE strpos(${recipientText}, a.addr) > 0)`, [addrs])
    .select('er.id', 'er.gmail_thread_id', 'er.to_address', 'er.cc_address', 'er.bcc_address', 'er.received_at');
  const out = [];
  for (const row of rows || []) {
    const ms = asMs(row.received_at);
    if (!Number.isFinite(ms)) continue;
    const { customerId } = await emailCustomerLink(conn, row);
    if (customerId) out.push({ customer_id: String(customerId), ms, origins: [] });
  }
  return out;
}

function indexSharedContacts(calls, texts, mails) {
  const byCust = new Map();
  const add = (cid, item) => { const k = String(cid); byCust.set(k, [...(byCust.get(k) || []), item]); };
  for (const c of calls || []) {
    const ms = asMs(c.at);
    const origins = String(c.direction || '').toLowerCase() === 'outbound'
      ? [c.twilio_call_sid].filter(Boolean).map(String)
      : [c.origin_lead_id, c.relay_lead_id, c.twilio_call_sid].filter(Boolean).map(String);
    if (Number.isFinite(ms) && c.customer_id) add(c.customer_id, { ms, origins });
  }
  for (const t of texts || []) {
    const ms = asMs(t.at);
    if (Number.isFinite(ms) && t.customer_id) add(t.customer_id, { ms, origins: [] });
  }
  for (const m of mails || []) add(m.customer_id, { ms: m.ms, origins: [] });
  return byCust;
}

async function addSharedCustomerContacts(conn, sharedLeads, touched) {
  const customerIds = [...new Set(sharedLeads.map((l) => (l.customer_id ? String(l.customer_id) : null)).filter(Boolean))];
  const earliestMs = Math.min(...sharedLeads.map((l) => asMs(inboundAtOf(l))).filter(Number.isFinite));
  if (!customerIds.length || !Number.isFinite(earliestMs)) return;
  const earliest = new Date(earliestMs);
  const { operatorReplySql, smsDeliveredSql, personCallBackSql } = require('./staff-contact');
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const { callEndedAtSql, callStartedAtSql } = require('./sms-pending-conversations');
  const [calls, texts, mails] = await Promise.all([
    whereNotSandboxCall(conn('call_log as cl'), 'cl.source').where('cl.status', 'completed')
      .whereIn('cl.customer_id', customerIds).whereIn('cl.direction', ['inbound', 'outbound'])
      .whereRaw(`${callStartedAtSql('cl')} > ?`, [earliest]).whereRaw(`${callEndedAtSql('cl')} IS NOT NULL`)
      .where((c) => c.where((p) => p.where('cl.direction', 'outbound').whereRaw(personCallBackSql('cl')))
        .orWhere((a) => a.where('cl.direction', 'inbound').where('cl.answered_by', 'human')))
      .select('cl.customer_id', 'cl.direction', 'cl.twilio_call_sid', conn.raw(`${callStartedAtSql('cl')} as at`),
        conn.raw("cl.metadata->>'lead_id' as origin_lead_id"), conn.raw("cl.metadata->>'relay_lead_id' as relay_lead_id")),
    excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
      .whereIn('os.customer_id', customerIds).whereRaw(operatorReplySql('os')).whereRaw(smsDeliveredSql('os'))
      .where('os.created_at', '>', earliest).select('os.customer_id', 'os.created_at as at'),
    loadSharedCustomerEmails(conn, sharedLeads, earliest),
  ]);
  const byCust = indexSharedContacts(calls, texts, mails);
  for (const lead of sharedLeads) {
    const floorMs = asMs(inboundAtOf(lead));
    const leadOrigins = [lead.id, lead.twilio_call_sid].filter(Boolean).map(String);
    if ((byCust.get(String(lead.customer_id)) || []).some((r) => r.ms > floorMs && !leadOrigins.some((o) => r.origins.includes(o)))) {
      touched.add(String(lead.id));
    }
  }
}

function effectiveFloorMs(lead, verdict) {
  const inboundMs = asMs(lead.first_contact_at);
  const reopenMs = verdict?.reopenedAt != null ? asMs(verdict.reopenedAt) : NaN;
  return Number.isFinite(reopenMs) ? Math.max(inboundMs, reopenMs) : inboundMs;
}

function directQuoteMatchesLead(lead, directQuote, floorMs) {
  if (!directQuote || directQuote.ms <= floorMs) return false;
  const leadCid = lead.customer_id ? String(lead.customer_id) : null;
  if (leadCid && directQuote.ownerCustomerId && directQuote.ownerCustomerId !== leadCid) return false;
  return true;
}

function hasPostInboundEvidence(lead, verdict, maps) {
  if (verdict && !verdict.skip) return true;
  const floorMs = effectiveFloorMs(lead, verdict);
  const directHit = directQuoteMatchesLead(lead, maps.directQuoteById.get(String(lead.estimate_id || '')), floorMs);
  const leadHit = directQuoteMatchesLead(lead, maps.quoteByLeadId?.get(String(lead.id || '')), floorMs);
  if (directHit || leadHit) return true;
  const cid = String(lead.customer_id || '');
  return Boolean(cid && ((maps.bookedByCustomer.get(cid) || 0) > floorMs || (maps.customerQuotes.get(cid) || 0) > floorMs));
}

async function findTouchedLeadIds(conn, candidates, { judgeLeadsFn = null } = {}) {
  const touched = new Set();
  if (!candidates.length) return touched;
  const normalized = candidates.map((l) => ({ ...l, first_contact_at: inboundAtOf(l) }));
  const judge = judgeLeadsFn || require('./lead-contact-sync').judgeLeads;
  const [verdicts, maps] = await Promise.all([
    judge(conn, normalized, { humanOnlyCalls: true, allowPostReopenContact: true, inboundOnlyOrigins: true }),
    loadCustomerBookingsAndQuotes(conn, normalized),
  ]);
  const sharedCustomerLeads = [];
  for (const lead of normalized) {
    const id = String(lead.id);
    const verdict = verdicts.get(id);
    if (hasPostInboundEvidence(lead, verdict, maps)) { touched.add(id); continue; }
    if (lead.customer_id && verdict && SHARED_IDENTITY_SKIPS.has(verdict.skip)) {
      const floorMs = effectiveFloorMs(lead, verdict);
      sharedCustomerLeads.push({ ...lead, first_contact_at: new Date(floorMs).toISOString() });
    }
  }
  if (sharedCustomerLeads.length) await addSharedCustomerContacts(conn, sharedCustomerLeads, touched);
  return touched;
}

function selectUntouchedLeads(rows, { now = new Date(), callLogBySid = null, touchedIds = new Set() } = {}) {
  const seen = new Set();
  return (rows || [])
    .filter((lead) => isCandidateRow(lead, callLogBySid, now) && !touchedIds.has(String(lead.id)))
    .sort((a, b) => asMs(inboundAtOf(a)) - asMs(inboundAtOf(b)))
    .filter((lead) => { const k = waitingPersonKey(lead); if (seen.has(k)) return false; seen.add(k); return true; });
}

const isViewedWebsiteQuoteLead = (lead) => String(lead?.status || '').toLowerCase() === 'estimate_viewed'
  && String(lead?.first_contact_channel || '').toLowerCase() === 'website_quote';

function untouchedWhyText(leads, listed, now) {
  const count = leads.length;
  const first = leads[0];
  const firstName = displayName(first);
  const allViewedWeb = leads.every(isViewedWebsiteQuoteLead);
  const anyViewedWeb = allViewedWeb || leads.some(isViewedWebsiteQuoteLead);
  if (count === 1) {
    return allViewedWeb
      ? `${firstName} viewed a website quote; waited ${formatAgeDays(inboundAtOf(first), now)} with no staff follow-up`
      : `${firstName} (${channelLabel(first)}) waited ${formatAgeDays(inboundAtOf(first), now)} with no call, quote, or visit`;
  }
  if (allViewedWeb) return `Website quotes viewed with no staff follow-up yet: ${listWords(listed, Math.max(0, count - listed.length))}`;
  if (anyViewedWeb) return `No staff follow-up yet: ${listWords(listed, Math.max(0, count - listed.length))}`;
  return `No human reply, quote, or visit yet: ${listWords(listed, Math.max(0, count - listed.length))}`;
}

function composeUntouchedLeadsAlert(leads, now = new Date()) {
  const count = leads.length;
  const first = leads[0];
  const firstName = displayName(first);
  const action = count === 1
    ? fitAction('Leads', firstName, [(who) => `Follow up with ${who}`, (who) => `Call ${who}`])
    : `${count} leads waiting over 24h with no reply`;
  const listed = leads.slice(0, 3).map((l) => `${displayName(l)} (${formatAgeDays(inboundAtOf(l), now)})`);
  const rawWhy = untouchedWhyText(leads, listed, now);
  const spec = {
    area: 'Leads', action: cutAtWord(action, 48), why: cutAtWord(rawWhy, MAX_WHY_CHARS),
    severity: 'needs-you', who: 'person', subject: { type: 'check', id: KEY_PREFIX }, doneWhen: 'count_zero',
    link: count === 1 ? `/admin/leads?lead=${encodeURIComponent(first.id)}` : '/admin/leads',
  };
  const detail = leads.map((l) => {
    const svc = safeName(String(l.service_interest || '').replace(/_/g, ' '), '').slice(0, 40);
    const label = isViewedWebsiteQuoteLead(l) ? 'website quote (viewed, no follow-up)' : channelLabel(l);
    return `- ${displayName(l)} · ${label}${svc ? ` · ${svc}` : ''} · waiting ${formatAgeDays(inboundAtOf(l), now)}`;
  }).join('\n');
  return { spec, detail };
}

async function closeOpenMorningBells(conn, { exceptKey = null, resolution, now }) {
  const q = NotificationService._private.openToCloser(conn('notifications').where({ recipient_type: 'admin' }), CLOSER_BY)
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY_PREFIX}:%`]);
  if (exceptKey) q.whereRaw("metadata->>'dedupeKey' <> ?", [exceptKey]);
  return q.update(NotificationService._private.doneColumns({ by: CLOSER_BY, resolution, at: now, keepExisting: true, conn }));
}

async function resolveDayCalendar(conn, today, calendar) {
  if (calendar) return calendar;
  const { dates } = await require('./scheduling/blackout-dates').getBlackoutLayers(today, today, conn);
  return { closed: dates };
}

const parseMeta = (raw) => { if (!raw) return {}; if (typeof raw === 'object') return raw; try { return JSON.parse(raw); } catch { return {}; } };

async function findStillUntouchedLeads(conn, leadIds, { now, judgeLeadsFn }) {
  if (!leadIds.length) return [];
  const rows = await excludeInternalTestLeads(conn('leads').whereIn('id', leadIds), conn).select(LEAD_COLS);
  if (!rows.length) return [];
  const callLogBySid = await loadCallLogDispositions(conn, rows);
  const eligible = rows.filter((lead) => isCandidateRow(lead, callLogBySid, now));
  const touchedIds = await findTouchedLeadIds(conn, eligible, { judgeLeadsFn });
  return selectUntouchedLeads(eligible, { now, callLogBySid, touchedIds });
}

function sameIdList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function composeMorningQuiet(spec) {
  try {
    return composeAdminAlert(spec);
  } catch (err) {
    if (err.code !== 'ADMIN_ALERT_RULE') throw err;
    return {
      headline: cutAtWord([spec.area, spec.action].filter(Boolean).join(' — '), MAX_HEADLINE_CHARS),
      why: spec.why,
      link: spec.link,
    };
  }
}

const trackedMorningIds = (meta) => [
  ...new Set([
    ...(Array.isArray(meta.tracked_untouched_lead_ids) ? meta.tracked_untouched_lead_ids.map(String) : []),
    ...(Array.isArray(meta.untouched_lead_ids) ? meta.untouched_lead_ids.map(String) : []),
  ]),
];

function buildQuietRefreshPatch(conn, row, meta, remainingLeads, trackedIds, now) {
  const alert = composeUntouchedLeadsAlert(remainingLeads, now);
  const composed = composeMorningQuiet(alert.spec);
  const stored = NotificationService.normalizeAdminText({
    category: 'alert', title: composed.headline, body: composed.why, detail: alert.detail,
  });
  const nextIds = remainingLeads.map((l) => String(l.id));
  const prevIds = Array.isArray(meta.untouched_lead_ids) ? meta.untouched_lead_ids.map(String) : [];
  const nextDetail = stored.detail ?? null;
  const hasDisplay = row.title != null || row.body != null;
  const sameDisplay = !hasDisplay || (row.title === stored.title
    && row.body === stored.body
    && (row.detail ?? null) === nextDetail
    && (row.link ?? null) === (composed.link ?? null));
  if (sameDisplay && sameIdList(prevIds, nextIds)) return null;
  const metaPatch = { tracked_untouched_lead_ids: trackedIds, untouched_lead_ids: nextIds };
  // Atomic jsonb merge so concurrent Reopen quietHoldFrom / rungAt updates are never clobbered.
  return {
    title: stored.title,
    body: stored.body,
    detail: nextDetail,
    link: composed.link,
    metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(metaPatch)]),
  };
}

async function settleUntouchedLeadsMorningBell({ now = new Date(), conn = db, judgeLeadsFn = null } = {}) {
  const openRows = await NotificationService._private.openToCloser(conn('notifications').where({ recipient_type: 'admin' }), CLOSER_BY)
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY_PREFIX}:%`]).select('id', 'title', 'body', 'detail', 'link', 'metadata', 'done_at');
  if (!Array.isArray(openRows) || !openRows.length) return { checked: 0, closed: 0 };
  const allIds = [...new Set(openRows.flatMap((r) => trackedMorningIds(parseMeta(r.metadata))))];
  const stillUntouchedLeads = await findStillUntouchedLeads(conn, allIds, { now, judgeLeadsFn });
  const stillById = new Map(stillUntouchedLeads.map((l) => [String(l.id), l]));
  let closed = 0;
  let refreshed = 0;
  for (const row of openRows) {
    const meta = parseMeta(row.metadata);
    const listed = trackedMorningIds(meta);
    if (!listed.length) continue;
    const remaining = listed.map((id) => stillById.get(id)).filter(Boolean);
    if (!remaining.length) {
      await NotificationService._private.openToCloser(conn('notifications').where({ id: row.id }), CLOSER_BY)
        .update(NotificationService._private.doneColumns({ by: CLOSER_BY, resolution: 'No listed leads remain untouched in the 1-14 day window', at: now, keepExisting: true, conn }));
      closed += 1;
      continue;
    }
    if (row.done_at) continue;
    const patch = buildQuietRefreshPatch(conn, row, meta, remaining, listed, now);
    if (!patch) continue;
    const updated = await conn('notifications').where({ id: row.id }).whereNull('done_at').update(patch);
    if (updated) refreshed += 1;
  }
  return { checked: openRows.length, closed, ...(refreshed ? { refreshed } : {}) };
}

async function runUntouchedLeadsMorningBell({ now = new Date(), conn = db, calendar = null, judgeLeadsFn = null } = {}) {
  const today = etDateString(now);
  const cal = await resolveDayCalendar(conn, today, calendar);
  if (cal?.closed instanceof Set && cal.closed.has(today)) { await settleUntouchedLeadsMorningBell({ now, conn, judgeLeadsFn }); return { skipped: true, reason: 'closed_day', count: 0, alerted: false }; }
  const rows = await loadAllCandidateLeadRows(conn, now);
  if (!rows.length) {
    await closeOpenMorningBells(conn, { resolution: 'No leads remain in the 1-14 day untouched window', now });
    return { skipped: false, scanned: 0, count: 0, alerted: false };
  }
  const callLogBySid = await loadCallLogDispositions(conn, rows);
  const eligible = rows.filter((lead) => isCandidateRow(lead, callLogBySid, now));
  const touchedIds = await findTouchedLeadIds(conn, eligible, { judgeLeadsFn });
  const untouched = selectUntouchedLeads(eligible, { now, callLogBySid, touchedIds });
  if (!untouched.length) {
    await closeOpenMorningBells(conn, { resolution: 'No leads remain in the 1-14 day untouched window', now });
    return { skipped: false, scanned: rows.length, count: 0, alerted: false };
  }
  const alert = composeUntouchedLeadsAlert(untouched, now);
  const dedupeKey = `${KEY_PREFIX}:${today}`;
  const incomingIds = untouched.map((l) => String(l.id));
  const notif = await raiseAdminAlert('alert', alert.spec, {
    dedupeKey, bell: true, refreshOnDedupe: true, ringOnRefresh: () => false,
    standingRefresh: (_existing, existingMeta) => ({
      metadata: { tracked_untouched_lead_ids: [...new Set([...trackedMorningIds(existingMeta || {}), ...incomingIds])] },
    }),
    detail: alert.detail, metadata: { untouched_lead_ids: incomingIds },
  });
  const alerted = Boolean(notif?.id && !notif.suppressed);
  if (alerted) await closeOpenMorningBells(conn, { exceptKey: dedupeKey, resolution: 'Replaced by a newer morning untouched-leads list', now });
  return { skipped: false, scanned: rows.length, count: untouched.length, alerted };
}

function isInMorningRunWindowET(now = new Date()) {
  const { hour, minute, dayOfWeek } = etParts(now);
  if (dayOfWeek === 0) return false;
  const mins = hour * 60 + minute;
  return mins >= MORNING_WINDOW_START_MINUTES && mins < MORNING_WINDOW_END_MINUTES;
}

async function runUntouchedLeadsMorningBellIfDue({ now = new Date(), conn = db, calendar = null, judgeLeadsFn = null } = {}) {
  if (!isInMorningRunWindowET(now)) { await settleUntouchedLeadsMorningBell({ now, conn, judgeLeadsFn }); return { skipped: true, reason: 'outside_morning_window', count: 0, alerted: false }; }
  const today = etDateString(now);
  const existing = await conn('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' = ?", [`${KEY_PREFIX}:${today}`]).first('id');
  if (existing) { await settleUntouchedLeadsMorningBell({ now, conn, judgeLeadsFn }); return { skipped: true, reason: 'already_ran_today', count: 0, alerted: false }; }
  return runUntouchedLeadsMorningBell({ now, conn, calendar, judgeLeadsFn });
}

module.exports = {
  runUntouchedLeadsMorningBell, runUntouchedLeadsMorningBellIfDue, settleUntouchedLeadsMorningBell,
  isInMorningRunWindowET, selectUntouchedLeads, composeUntouchedLeadsAlert, findTouchedLeadIds,
  KEY_PREFIX, CLOSER_BY, MIN_AGE_MS, MAX_AGE_MS, PAGE_SIZE,
};
