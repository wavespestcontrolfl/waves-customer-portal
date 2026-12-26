'use strict';

/**
 * Same-day Speed-to-Lead (15 min) & End-of-Day Unsent-Draft Quotes (5:30 PM ET)
 * internal admin alarms ($0 spend, 0 new gates, zero customer messages sent).
 *
 * Owner ruling 2026-11-30 ("ok go", Queue row 69):
 *   1. Lead Speed SLA: rolling internal admin bell when a 'new' website_quote,
 *      form, or email lead has waited >= 15 office-hours minutes (8 AM–8 PM ET,
 *      skipping holiday blackouts) with no staff contact, sent estimate, or
 *      booked visit. Updates quietly as leads are worked; auto-closes when 0
 *      remain (truthfully distinguishing contacted vs aged past 24h).
 *   2. 5:30 PM ET Unsent-Draft Quotes & Unquoted Calls: one daily internal
 *      admin bell when any recent non-archived draft quote (15 min–7d old,
 *      unsuperseded) sits unsent OR any qualified inbound call from the last
 *      48 hours (15 min–48h old) has no quote and no booked visit at end of
 *      shift. Auto-closes once every listed draft and call is resolved.
 */

const db = require('../models/db');
const NotificationService = require('./notification-service');
const { etDateString, etParts, addETDays } = require('../utils/datetime-et');
const { stripEmoji } = require('../utils/strip-emoji');
const { isInternalTestCustomerId, INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { excludeInternalTestLeads, waitingPersonKey } = require('./lead-waiting-queue');
const { raiseAdminAlert, composeAdminAlert, breaksAlertRules, cutAtWord, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { tidyName, fitAction, listWords } = require('./admin-alert-names');
const { sameProperty } = require('./estimate-draft-retire');
const { phoneIdentityKey } = require('../utils/phone');

const DIGITAL_LEAD_CHANNELS = Object.freeze(['website_quote', 'form', 'email']);
const LEAD_SLA_MINUTES = 15;
const LEAD_WINDOW_MS = 24 * 60 * 60 * 1000;
// Match callback-cards staffedDeadline's 60-day closed-day span (followup-sla-watcher.js)
// so leads submitted before closed weekends or multi-day holidays remain eligible when office hours resume.
const CLOSED_SPAN_DAYS = 60;
const LEAD_LOOKBACK_MS = LEAD_WINDOW_MS + CLOSED_SPAN_DAYS * 24 * 60 * 60 * 1000;
const DRAFT_MIN_AGE_MS = 15 * 60 * 1000;
const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UNQUOTED_CALL_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const UNQUOTED_CALL_MIN_DURATION_SEC = 30;
const UNQUOTED_CALL_ESTIMATE_SLACK_MS = 5 * 60 * 1000;
const UNQUOTED_CALL_OPEN_STATUSES = Object.freeze(['new', 'contacted']);
const UNQUOTED_CALL_EXCLUDED_DISPOSITIONS = new Set(['spam_discarded', 'wrong_number_closed', 'no_action_needed', 'booked']);
const DAY_OPEN = '08:00';
const DAY_CLOSE = '20:00';
const OPEN_CALENDAR = Object.freeze({ start: DAY_OPEN, end: DAY_CLOSE, closed: new Set() });

const LEAD_SLA_ROLLING_KEY = 'lead-speed-sla-rolling';
const UNSENT_DRAFTS_KEY_PREFIX = 'unsent-draft-quotes-eod';
const SHARED_IDENTITY_SKIP_REASONS = new Set(['shared_phone', 'shared_email', 'multiple_open_leads_for_customer']);

const CHANNEL_LABEL = Object.freeze({
  website_quote: 'website quote',
  form: 'web form',
  email: 'email',
});

const LEAD_SELECT_COLS = Object.freeze([
  'id', 'first_name', 'last_name', 'phone', 'email', 'customer_id', 'estimate_id',
  'twilio_call_sid', 'first_contact_channel', 'status', 'first_contact_at',
  'created_at', 'response_time_minutes', 'deleted_at', 'converted_at',
]);

const UNQUOTED_CALL_SELECT_COLS = Object.freeze([
  'id', 'first_name', 'last_name', 'phone', 'email', 'customer_id', 'estimate_id',
  'twilio_call_sid', 'lead_type', 'first_contact_channel', 'status', 'is_qualified',
  'service_interest', 'first_contact_at', 'created_at', 'deleted_at', 'converted_at',
]);

function parseMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '')) || {}; } catch { return {}; }
}

function asTime(value) {
  if (!value) return NaN;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function safeAlertName(raw, fallback) {
  const cleaned = stripEmoji(tidyName(raw))
    .replace(/[!?[\]]+/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
    .replace(/\b[0-9a-f]{12,}\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned && !breaksAlertRules(cleaned) ? cleaned : fallback;
}

function isWithinOfficeHoursET(now = new Date(), calendar = OPEN_CALENDAR) {
  const day = etDateString(now);
  if (calendar?.closed instanceof Set && calendar.closed.has(day)) return false;
  const { hour, minute } = etParts(now);
  // Include the 20:00 closing tick (minute < 5 for scheduler jitter) so staffed deadlines
  // landing in 19:55:01–20:00:00 ET are evaluated before closed nights/weekends; staffedDeadline
  // never lands past 20:00:00, so after-hours leads stay deferred until 08:00 next open day.
  return (hour >= 8 && hour < 20) || (hour === 20 && minute < 5);
}

async function loadOfficeCalendar(conn, from, now = new Date()) {
  const { getBlackoutLayers } = require('./scheduling/blackout-dates');
  const { dates } = await getBlackoutLayers(etDateString(from), etDateString(addETDays(now, CLOSED_SPAN_DAYS)), conn);
  return { start: DAY_OPEN, end: DAY_CLOSE, closed: dates };
}

function leadInboundAt(row) {
  return row?.first_contact_at || row?.created_at || null;
}

function leadSpeedDueAt(inboundAt, calendar = OPEN_CALENDAR, minutes = LEAD_SLA_MINUTES) {
  const at = new Date(inboundAt);
  if (Number.isNaN(at.getTime())) return null;
  return require('./callback-cards').staffedDeadline(at, calendar, minutes);
}

function isUnworkedDigitalLeadRow(row) {
  if (!row || row.deleted_at || row.converted_at) return false;
  if (String(row.status || '').toLowerCase() !== 'new') return false;
  if (row.response_time_minutes != null) return false;
  if (!DIGITAL_LEAD_CHANNELS.includes(String(row.first_contact_channel || '').toLowerCase())) return false;
  if (isInternalTestCustomerId(row.customer_id)) return false;
  return true;
}

/** Pure: 'new' digital leads whose 15-minute office-hours SLA elapsed within the rolling 24h window. */
function selectOverdueDigitalLeads(rows, { now = new Date(), calendar = OPEN_CALENDAR } = {}) {
  const nowMs = now.getTime();
  const floorMs = nowMs - LEAD_WINDOW_MS;
  const out = [];
  for (const row of rows || []) {
    if (!isUnworkedDigitalLeadRow(row)) continue;
    const inbound = leadInboundAt(row);
    const dueAt = leadSpeedDueAt(inbound, calendar, LEAD_SLA_MINUTES);
    if (!dueAt) continue;
    const dueMs = dueAt.getTime();
    if (dueMs <= nowMs && dueMs > floorMs) {
      out.push({ ...row, sla_due_at: dueAt });
    }
  }
  return out.sort((a, b) => a.sla_due_at - b.sla_due_at);
}

function leadDisplayName(row) {
  const full = [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim();
  return safeAlertName(full, 'New lead');
}

function formatWaitAge(inboundAt, now) {
  const mins = Math.max(LEAD_SLA_MINUTES, Math.round((now.getTime() - asTime(inboundAt)) / 60000));
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function groupOverduePeople(leads) {
  const byKey = new Map();
  for (const lead of leads) {
    const key = waitingPersonKey(lead);
    if (!byKey.has(key)) byKey.set(key, lead);
  }
  return [...byKey.values()];
}

function composeLeadSpeedAlert(leads, now = new Date()) {
  const people = groupOverduePeople(leads);
  const count = people.length;
  const first = people[0];
  const channelText = CHANNEL_LABEL[String(first.first_contact_channel || '').toLowerCase()] || 'digital';
  const firstName = leadDisplayName(first);
  const action = count === 1
    ? fitAction('Leads', firstName, [
      (who) => `Reply to ${who} (${channelText})`,
      (who) => `Reply to ${who}`,
    ])
    : `${count} new web leads waiting over 15 min`;
  const listedNames = people.slice(0, 3).map((l) => `${leadDisplayName(l)} (${formatWaitAge(leadInboundAt(l), now)})`);
  const extra = Math.max(0, count - listedNames.length);
  const rawWhy = count === 1
    ? `${firstName} sent a ${channelText} lead ${formatWaitAge(leadInboundAt(first), now)} ago with no reply yet`
    : `Waiting for first contact: ${listWords(listedNames, extra)}`;
  const link = count === 1
    ? `/admin/leads?lead=${encodeURIComponent(first.id)}`
    : '/admin/leads';
  const spec = {
    area: 'Leads',
    action,
    why: cutAtWord(rawWhy, MAX_WHY_CHARS),
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'check', id: LEAD_SLA_ROLLING_KEY },
    doneWhen: 'count_zero',
    link,
  };
  const composed = composeAdminAlert(spec);
  const detail = people.map((l) => {
    const ch = CHANNEL_LABEL[String(l.first_contact_channel || '').toLowerCase()] || 'digital';
    return `- ${leadDisplayName(l)} · ${ch} · waiting ${formatWaitAge(leadInboundAt(l), now)}`;
  }).join('\n');
  const stored = NotificationService.normalizeAdminText({
    category: 'alert',
    title: composed.headline,
    body: composed.why,
    detail,
  });
  return { spec, detail, stored, metadata: composed.metadata, link };
}

async function loadDirectEstimateHandoffs(conn, leads) {
  const estimateIds = [...new Set(leads.map((l) => l.estimate_id).filter(Boolean))];
  if (!estimateIds.length) return new Map();
  const { handedOffWithin, HANDOFF_COLS, latestHandoffAt } = require('./call-commitments');
  const earliest = new Date(Math.min(...leads.map((l) => asTime(leadInboundAt(l)))));
  const rows = await handedOffWithin(conn('estimates').whereIn('estimates.id', estimateIds), earliest)
    .select(HANDOFF_COLS(conn));
  const map = new Map();
  for (const r of rows) {
    const at = latestHandoffAt(r);
    if (at) map.set(String(r.id), at.getTime());
  }
  return map;
}

async function hasCustomerQuoteHandoff(conn, customerId, inboundAt) {
  if (!customerId || !inboundAt) return false;
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  const row = await whereEstimateCustomerOwnership(
    handedOffWithin(conn('estimates'), new Date(inboundAt)),
    customerId,
  ).first('estimates.id');
  return Boolean(row);
}

// When one person submits duplicate digital leads (e.g. web form + quote wizard)
// linked to the same customer_id, lead-contact-sync conservatively skips mutating
// leads.status because multiple open leads share the phone/customer. For the
// read-only SLA alarm, a verified human call or delivered staff text tied to that
// exact customer_id after the lead arrived still proves first contact occurred.
async function loadCustomerHumanContacts(conn, sharedLeads) {
  const customerIds = [...new Set(sharedLeads.map((l) => (l.customer_id == null ? null : String(l.customer_id))).filter(Boolean))];
  if (!customerIds.length) return new Map();
  const earliestMs = Math.min(...sharedLeads.map((l) => asTime(leadInboundAt(l))).filter(Number.isFinite));
  if (!Number.isFinite(earliestMs)) return new Map();
  const earliest = new Date(earliestMs);
  const { operatorReplySql, smsDeliveredSql, personCallBackSql } = require('./staff-contact');
  const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
  const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
  const { callEndedAtSql, callStartedAtSql } = require('./sms-pending-conversations');
  const started = callStartedAtSql('cl');
  const ended = callEndedAtSql('cl');

  const [calls, texts] = await Promise.all([
    whereNotSandboxCall(conn('call_log as cl'), 'cl.source')
      .where('cl.status', 'completed')
      .whereIn('cl.customer_id', customerIds)
      .whereIn('cl.direction', ['inbound', 'outbound'])
      .whereRaw(`${started} > ?`, [earliest])
      .whereRaw(`${ended} IS NOT NULL`)
      .where((connected) => connected
        .where((placed) => placed.where('cl.direction', 'outbound').whereRaw(personCallBackSql('cl')))
        .orWhere((answered) => answered.where('cl.direction', 'inbound').where('cl.answered_by', 'human')))
      .select(
        'cl.id', 'cl.customer_id', 'cl.twilio_call_sid',
        conn.raw(`${started} as at`),
        conn.raw("cl.metadata->>'lead_id' as origin_lead_id"),
        conn.raw("cl.metadata->>'relay_lead_id' as relay_lead_id"),
      ),
    excludeUnresolvedSendReservations(conn('sms_log as os').where('os.direction', 'outbound'), 'os')
      .whereIn('os.customer_id', customerIds)
      .whereRaw(operatorReplySql('os'))
      .whereRaw(smsDeliveredSql('os'))
      .where('os.created_at', '>', earliest)
      .select('os.id', 'os.customer_id', 'os.created_at as at'),
  ]);

  const byCustomer = new Map();
  const push = (cid, item) => {
    const key = String(cid);
    const list = byCustomer.get(key) || [];
    list.push(item);
    byCustomer.set(key, list);
  };
  for (const c of calls || []) {
    const atMs = asTime(c.at);
    if (!Number.isFinite(atMs) || c.customer_id == null) continue;
    push(c.customer_id, {
      atMs,
      originOf: [c.origin_lead_id, c.relay_lead_id, c.twilio_call_sid].filter(Boolean).map(String),
    });
  }
  for (const t of texts || []) {
    const atMs = asTime(t.at);
    if (!Number.isFinite(atMs) || t.customer_id == null) continue;
    push(t.customer_id, { atMs, originOf: [] });
  }
  return byCustomer;
}

function hasCustomerHumanContactAfter(lead, inboundMs, contactsByCustomer) {
  if (lead.customer_id == null) return false;
  const rows = contactsByCustomer.get(String(lead.customer_id));
  if (!rows || !rows.length) return false;
  const origins = [lead.id, lead.twilio_call_sid].filter(Boolean).map(String);
  return rows.some((row) => row.atMs > inboundMs && !origins.some((o) => row.originOf.includes(o)));
}

async function addSharedIdentityCustomerContacts(conn, sharedLeads, contacted) {
  if (!sharedLeads.length) return;
  const contactsByCustomer = await loadCustomerHumanContacts(conn, sharedLeads);
  for (const lead of sharedLeads) {
    if (hasCustomerHumanContactAfter(lead, asTime(leadInboundAt(lead)), contactsByCustomer)) {
      contacted.add(String(lead.id));
    }
  }
}

async function findContactedLeadIds(conn, candidates, { judgeLeadsFn = null } = {}) {
  const contacted = new Set();
  if (!candidates.length) return contacted;
  const remaining = [];
  for (const lead of candidates) {
    if (lead.response_time_minutes != null) {
      contacted.add(String(lead.id));
    } else {
      remaining.push({ ...lead, first_contact_at: leadInboundAt(lead) });
    }
  }
  if (!remaining.length) return contacted;

  const judge = judgeLeadsFn || require('./lead-contact-sync').judgeLeads;
  const [verdicts, directHandoffs] = await Promise.all([
    judge(conn, remaining, { humanOnlyCalls: true, allowPostReopenContact: true }),
    loadDirectEstimateHandoffs(conn, remaining),
  ]);

  const sharedForCustomerCheck = [];
  for (const lead of remaining) {
    const id = String(lead.id);
    const inboundMs = asTime(leadInboundAt(lead));
    const verdict = verdicts.get(id);
    if (verdict && !verdict.skip) {
      contacted.add(id);
      continue;
    }
    const directMs = lead.estimate_id ? directHandoffs.get(String(lead.estimate_id)) : null;
    if (directMs && directMs > inboundMs) {
      contacted.add(id);
      continue;
    }
    if (lead.customer_id && await hasCustomerQuoteHandoff(conn, lead.customer_id, leadInboundAt(lead))) {
      contacted.add(id);
      continue;
    }
    if (lead.customer_id && verdict && SHARED_IDENTITY_SKIP_REASONS.has(verdict.skip)) {
      sharedForCustomerCheck.push(lead);
    }
  }
  await addSharedIdentityCustomerContacts(conn, sharedForCustomerCheck, contacted);
  return contacted;
}

async function loadLatestLeadSpeedBell(conn) {
  return conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${LEAD_SLA_ROLLING_KEY}:%`])
    .orderBy('created_at', 'desc')
    .first('id', 'metadata', 'read_at', 'title', 'body', 'detail', 'link', 'done_at');
}

async function emptiedLeadResolution(conn, shownIds, { judgeLeadsFn = null } = {}) {
  if (!shownIds.length) return 'All overdue digital leads were contacted';
  const rows = await conn('leads').whereIn('id', shownIds).select(LEAD_SELECT_COLS);
  const stillNew = rows.filter(isUnworkedDigitalLeadRow);
  if (!stillNew.length) return 'All overdue digital leads were contacted';
  const contacted = await findContactedLeadIds(conn, stillNew, { judgeLeadsFn });
  const unworkedCount = stillNew.filter((l) => !contacted.has(String(l.id))).length;
  return unworkedCount
    ? `${unworkedCount} still waiting in Leads (aged past 24h)`
    : 'All overdue digital leads were contacted';
}

async function closeLeadSpeedBell(conn, latest, meta, resolution, now) {
  await conn('notifications').where({ id: latest.id }).update({
    ...NotificationService._private.doneColumns({
      by: 'lead-speed-sla',
      resolution,
      at: now,
      keepExisting: true,
      conn,
    }),
    metadata: JSON.stringify({ ...meta, emptied: true }),
  });
}

function isUnchangedLeadBell(alert, latest, ids, shown) {
  return alert.stored.title === latest.title
    && alert.stored.body === latest.body
    && (alert.stored.detail ?? null) === (latest.detail ?? null)
    && alert.link === latest.link
    && ids.length === shown.length;
}

async function retirePreviousLeadBells(conn, currentKey, now) {
  await NotificationService._private.openToCloser(conn('notifications').where({ recipient_type: 'admin' }), 'lead-speed-sla')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${LEAD_SLA_ROLLING_KEY}:%`])
    .whereRaw("metadata->>'dedupeKey' <> ?", [currentKey])
    .update(NotificationService._private.doneColumns({
      by: 'lead-speed-sla',
      resolution: 'Replaced by a newer lead speed alert',
      at: now,
      keepExisting: true,
      conn,
    }));
}

// A lead with its own open bell gets louder there (new-lead-reminder.js); one already on the list stays until it is worked.
// That reminder runs Monday to Saturday, 8 to 6. In this list's other hours (evenings, Sunday) the list covers every lead.
async function leadsForList(conn, unworked, shown, now) {
  if (!require('./new-lead-reminder').__private.inBusinessHours(now)) return unworked;
  if (!unworked.some((l) => !shown.includes(String(l.id)))) return unworked;
  const own = await require('./lead-one-alert').leadsWithOwnAlert(conn, now).catch((err) => {
    require('./logger').warn(`[lead-speed-sla] own alerts not read, the list covers every lead: ${err.code || err.name}`);
    return new Set();
  });
  return unworked.filter((l) => shown.includes(String(l.id)) || !own.has(String(l.id).toLowerCase()));
}

async function publishLeadSpeedBell(conn, waiting, now, { judgeLeadsFn = null } = {}) {
  const latest = await loadLatestLeadSpeedBell(conn);
  const meta = parseMeta(latest?.metadata);
  // Preserve shown IDs even when an admin manually marked the bell Done (done_at set,
  // meta.emptied unset) so unchanged overdue leads never re-ring every 5 minutes.
  const shown = latest && !meta.emptied ? (meta.overdue_lead_ids || []).map(String) : [];
  const unworked = await leadsForList(conn, waiting, shown, now);
  const ids = unworked.map((l) => String(l.id)).sort();
  const fresh = ids.filter((id) => !shown.includes(id));

  if (fresh.length) {
    const alert = composeLeadSpeedAlert(unworked, now);
    const key = `${LEAD_SLA_ROLLING_KEY}:${now.toISOString()}`;
    const notif = await raiseAdminAlert('alert', alert.spec, {
      dedupeKey: key,
      bell: true,
      detail: alert.detail,
      metadata: { overdue_lead_ids: ids },
    });
    if (notif?.id && !notif.suppressed) await retirePreviousLeadBells(conn, key, now);
    return { alerted: fresh.length, closed: 0 };
  }

  if (!shown.length || !latest) return { alerted: 0, closed: 0 };
  if (!ids.length) {
    const resolution = await emptiedLeadResolution(conn, shown, { judgeLeadsFn });
    await closeLeadSpeedBell(conn, latest, meta, resolution, now);
    return { alerted: 0, closed: latest.done_at ? 0 : 1 };
  }
  if (latest.done_at) return { alerted: 0, closed: 0 };

  const alert = composeLeadSpeedAlert(unworked, now);
  if (isUnchangedLeadBell(alert, latest, ids, shown)) return { alerted: 0, closed: 0 };
  await conn('notifications').where({ id: latest.id }).whereNull('done_at').update({
    title: alert.stored.title,
    body: alert.stored.body,
    detail: alert.stored.detail,
    link: alert.link,
    metadata: NotificationService._private.quietMetadata(conn, { ...meta, ...alert.metadata, overdue_lead_ids: ids }),
  });
  return { alerted: 0, closed: 0 };
}

async function settleOpenLeadBellAfterHours(conn, now, { judgeLeadsFn = null } = {}) {
  const latest = await loadLatestLeadSpeedBell(conn);
  const meta = parseMeta(latest?.metadata);
  const shown = latest && !meta.emptied ? (meta.overdue_lead_ids || []).map(String) : [];
  if (!shown.length) return 0;
  const rows = await conn('leads').whereIn('id', shown).select(LEAD_SELECT_COLS);
  const stillNew = rows.filter(isUnworkedDigitalLeadRow);
  const contacted = stillNew.length ? await findContactedLeadIds(conn, stillNew, { judgeLeadsFn }) : new Set();
  if (stillNew.some((l) => !contacted.has(String(l.id)))) return 0;
  await closeLeadSpeedBell(conn, latest, meta, 'All overdue digital leads were contacted', now);
  return latest.done_at ? 0 : 1;
}

async function runLeadSpeedSlaAlarm({ now = new Date(), conn = db, calendar = null, judgeLeadsFn = null } = {}) {
  const cal = calendar || await loadOfficeCalendar(conn, new Date(now.getTime() - LEAD_LOOKBACK_MS), now);
  if (!isWithinOfficeHoursET(now, cal)) {
    const closed = await settleOpenLeadBellAfterHours(conn, now, { judgeLeadsFn });
    return { skipped: true, reason: 'outside_office_hours', overdue: 0, alerted: 0, closed };
  }
  const since = new Date(now.getTime() - LEAD_LOOKBACK_MS);
  const query = conn('leads')
    .where('status', 'new')
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereNull('response_time_minutes')
    .whereIn('first_contact_channel', DIGITAL_LEAD_CHANNELS)
    .whereRaw('COALESCE(first_contact_at, created_at) >= ?', [since])
    .orderByRaw('COALESCE(first_contact_at, created_at) desc')
    .limit(200);
  const rows = await excludeInternalTestLeads(query, conn).select(LEAD_SELECT_COLS);

  const candidates = selectOverdueDigitalLeads(rows, { now, calendar: cal });
  const contacted = await findContactedLeadIds(conn, candidates, { judgeLeadsFn });
  const unworked = candidates.filter((l) => !contacted.has(String(l.id)));
  const outcome = await publishLeadSpeedBell(conn, unworked, now, { judgeLeadsFn });
  return { skipped: false, scanned: rows.length, overdue: unworked.length, ...outcome };
}

// ── 5:30 PM ET Unsent-Draft Quotes Alarm ─────────────────────────────────────

function estimateDollarValue(row) {
  const candidates = [row?.annual_total, row?.onetime_total, Number(row?.monthly_total) > 0 ? Number(row.monthly_total) * 12 : 0];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function estimateOwnerKeys(row) {
  const keys = [];
  if (row?.customer_id) keys.push(`c:${row.customer_id}`);
  const phone = phoneIdentityKey(row?.customer_phone);
  if (phone) keys.push(`p:${phone}`);
  const email = String(row?.customer_email || '').trim().toLowerCase();
  if (email) keys.push(`e:${email}`);
  return keys;
}

function buildSentByOwnerMap(laterSentEstimates) {
  const { latestHandoffAt } = require('./call-commitments');
  const sentByKey = new Map();
  for (const sent of laterSentEstimates || []) {
    if (!sent || sent.archived_at) continue;
    if (String(sent.status || '').toLowerCase() === 'draft') continue;
    // Require canonical real delivery or customer acceptance evidence (never bare sent_at,
    // which suppressed sends can stamp without reaching the customer).
    const handoffAt = latestHandoffAt(sent);
    const createdAtMs = asTime(sent.created_at);
    if (!handoffAt || !Number.isFinite(createdAtMs)) continue;
    const sentAtMs = handoffAt.getTime();
    const entry = {
      id: sent.id ? String(sent.id) : null,
      createdAtMs,
      sentAtMs,
      property_id: sent.property_id || null,
      address: sent.address || '',
    };
    for (const key of estimateOwnerKeys(sent)) {
      const list = sentByKey.get(key) || [];
      list.push(entry);
      sentByKey.set(key, list);
    }
  }
  return sentByKey;
}

function isSupersededBySamePropertySend(draft, createdMs, sentByKey) {
  const draftId = draft.id ? String(draft.id) : null;
  for (const key of estimateOwnerKeys(draft)) {
    const sends = sentByKey.get(key);
    if (!sends) continue;
    for (const sent of sends) {
      if (draftId && sent.id && draftId === sent.id) continue;
      // Match estimate-draft-retire.js: only a NEWER quote (created after the draft)
      // with a real delivery after the draft supersedes it — resending an older quote never does.
      if (sent.createdAtMs <= createdMs || sent.sentAtMs <= createdMs) continue;
      if (sameProperty({
        draft_property_id: draft.property_id || null,
        draft_address: draft.address || '',
        sent_property_id: sent.property_id || null,
        sent_address: sent.address || '',
      })) {
        return true;
      }
    }
  }
  return false;
}

function isCustomerBookedAfterDraft(draft, createdMs, bookedByCustomer) {
  if (!draft?.customer_id || !(bookedByCustomer instanceof Map)) return false;
  const entries = bookedByCustomer.get(String(draft.customer_id));
  const visits = Array.isArray(entries) ? entries : (entries ? [{ created_at: entries }] : []);
  const { bookingMatchesDraft } = require('./lead-estimate-auto-send');
  return visits.some((v) => {
    const bookedMs = asTime(v?.created_at ?? v?.latest_created_at ?? v);
    return Number.isFinite(bookedMs) && bookedMs > createdMs && bookingMatchesDraft(v, draft);
  });
}

function isDraftStillUnsent(draft, sentByKey, bookedByCustomer = null) {
  if (!draft || draft.archived_at || draft.sent_at) return false;
  if (String(draft.status || '').toLowerCase() !== 'draft') return false;
  if (isInternalTestCustomerId(draft.customer_id)) return false;
  const lowName = String(draft.customer_name || '').trim().toLowerCase();
  if (lowName && INTERNAL_TEST_CUSTOMERS.includes(lowName)) return false;
  const createdMs = asTime(draft.created_at);
  if (!Number.isFinite(createdMs)) return false;
  if (isCustomerBookedAfterDraft(draft, createdMs, bookedByCustomer)) return false;
  return !isSupersededBySamePropertySend(draft, createdMs, sentByKey);
}

function isDuplicateDraftForSameOwnerAndProperty(candidate, kept) {
  const keysA = estimateOwnerKeys(candidate);
  const keysB = new Set(estimateOwnerKeys(kept));
  if (!keysA.length || !keysA.some((k) => keysB.has(k))) return false;
  return sameProperty({
    draft_property_id: candidate.property_id || null,
    draft_address: candidate.address || '',
    sent_property_id: kept.property_id || null,
    sent_address: kept.address || '',
  });
}

function sortAndDedupeDrafts(drafts) {
  const sorted = [...(drafts || [])].sort((a, b) => estimateDollarValue(b) - estimateDollarValue(a) || asTime(b.created_at) - asTime(a.created_at));
  const out = [];
  for (const draft of sorted) {
    if (out.some((kept) => isDuplicateDraftForSameOwnerAndProperty(draft, kept))) continue;
    out.push(draft);
  }
  return out;
}

/** Pure: recent unsent non-archived drafts not superseded by a later sent/accepted quote or booked visit, deduped per person+property. */
function selectUnsentRecentDrafts(drafts, laterSentEstimates = [], { now = new Date(), bookedByCustomer = null } = {}) {
  const nowMs = now.getTime();
  const minCreatedMs = nowMs - DRAFT_MAX_AGE_MS;
  const maxCreatedMs = nowMs - DRAFT_MIN_AGE_MS;
  const sentByKey = buildSentByOwnerMap(laterSentEstimates);

  const eligible = [];
  for (const draft of drafts || []) {
    if (!isDraftStillUnsent(draft, sentByKey, bookedByCustomer)) continue;
    const createdMs = asTime(draft.created_at);
    if (createdMs < minCreatedMs || createdMs > maxCreatedMs) continue;
    eligible.push(draft);
  }
  return sortAndDedupeDrafts(eligible);
}

function formatWholeDollars(amount) {
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}

const leadOwnerKeys = (lead) => estimateOwnerKeys({
  customer_id: lead?.customer_id,
  customer_phone: lead?.phone,
  customer_email: lead?.email,
});

function isCallLogExcludedForUnquotedAlarm(callRow, lead) {
  if (!callRow) return false;
  if (String(callRow.source || '').toLowerCase().includes('sandbox')) return true;
  if (UNQUOTED_CALL_EXCLUDED_DISPOSITIONS.has(String(callRow.disposition || '').toLowerCase())) return true;
  if (callRow.duration_seconds != null && Number(callRow.duration_seconds) < UNQUOTED_CALL_MIN_DURATION_SEC) return true;
  return String(callRow.answered_by || '').toLowerCase() === 'ai_agent' && !String(lead?.service_interest || '').trim();
}

function isOpenQualifiedInboundCallRow(lead, callLogBySid = null) {
  if (!lead || lead.deleted_at || lead.converted_at || lead.is_qualified !== true) return false;
  if (String(lead.lead_type || '').toLowerCase() !== 'inbound_call') return false;
  if (!UNQUOTED_CALL_OPEN_STATUSES.includes(String(lead.status || '').toLowerCase())) return false;
  if (isInternalTestCustomerId(lead.customer_id)) return false;
  const fullName = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim().toLowerCase();
  if (fullName && INTERNAL_TEST_CUSTOMERS.includes(fullName)) return false;
  const callRow = lead.twilio_call_sid && callLogBySid instanceof Map ? callLogBySid.get(String(lead.twilio_call_sid)) : null;
  return !isCallLogExcludedForUnquotedAlarm(callRow, lead);
}

function buildActiveDraftByOwnerMap(activeDrafts) {
  const byKey = new Map();
  const byId = new Map();
  for (const draft of activeDrafts || []) {
    const createdAtMs = !draft || draft.archived_at ? NaN : asTime(draft.created_at);
    if (!Number.isFinite(createdAtMs)) continue;
    const entry = { id: draft.id ? String(draft.id) : null, createdAtMs };
    if (entry.id) byId.set(entry.id, entry);
    for (const key of estimateOwnerKeys(draft)) byKey.set(key, [...(byKey.get(key) || []), entry]);
  }
  return { byKey, byId };
}

function buildDeliveredByIdMap(laterSentEstimates) {
  const { latestHandoffAt } = require('./call-commitments');
  const byId = new Map();
  for (const sent of laterSentEstimates || []) {
    if (!sent || sent.archived_at || String(sent.status || '').toLowerCase() === 'draft' || !sent.id) continue;
    const handoffAt = latestHandoffAt(sent);
    const createdAtMs = asTime(sent.created_at);
    if (handoffAt && Number.isFinite(createdAtMs)) byId.set(String(sent.id), { createdAtMs, sentAtMs: handoffAt.getTime() });
  }
  return byId;
}

function hasQuoteAfterCall(lead, inboundMs, sentByKey, deliveredById, draftMap = null) {
  const floorMs = inboundMs - UNQUOTED_CALL_ESTIMATE_SLACK_MS;
  const linkedId = lead.estimate_id ? String(lead.estimate_id) : null;
  const linkedSent = linkedId ? deliveredById.get(linkedId) : null;
  if (linkedSent && (linkedSent.createdAtMs >= floorMs || linkedSent.sentAtMs >= floorMs)) return true;
  const linkedDraft = linkedId ? draftMap?.byId.get(linkedId) : null;
  if (linkedDraft && linkedDraft.createdAtMs >= floorMs) return true;
  for (const key of leadOwnerKeys(lead)) {
    if ((sentByKey.get(key) || []).some((s) => s.createdAtMs >= floorMs || s.sentAtMs >= floorMs)) return true;
    if ((draftMap?.byKey.get(key) || []).some((d) => d.createdAtMs >= floorMs)) return true;
  }
  return false;
}

function hasBookingAfterCall(lead, inboundMs, bookedByCustomer) {
  if (!lead?.customer_id || !(bookedByCustomer instanceof Map)) return false;
  const floorMs = inboundMs - UNQUOTED_CALL_ESTIMATE_SLACK_MS;
  return (bookedByCustomer.get(String(lead.customer_id)) || []).some((v) => {
    const bookedMs = asTime(v?.created_at ?? v?.latest_created_at ?? v);
    return Number.isFinite(bookedMs) && bookedMs >= floorMs;
  });
}

/** Pure: qualified inbound calls (15m–48h old) with no quote (draft or delivered) and no live booked visit, deduped per person. */
function selectUnquotedQualifiedCalls(
  callLeads,
  { now = new Date(), callLogBySid = null, activeDrafts = [], laterSentEstimates = [], bookedByCustomer = null } = {},
) {
  const minInboundMs = now.getTime() - UNQUOTED_CALL_MAX_AGE_MS;
  const maxInboundMs = now.getTime() - DRAFT_MIN_AGE_MS;
  const sentByKey = buildSentByOwnerMap(laterSentEstimates);
  const deliveredById = buildDeliveredByIdMap(laterSentEstimates);
  const draftMap = buildActiveDraftByOwnerMap(activeDrafts);
  const eligible = (callLeads || []).filter((lead) => {
    if (!isOpenQualifiedInboundCallRow(lead, callLogBySid)) return false;
    const inboundMs = asTime(leadInboundAt(lead));
    return Number.isFinite(inboundMs) && inboundMs >= minInboundMs && inboundMs <= maxInboundMs
      && !hasQuoteAfterCall(lead, inboundMs, sentByKey, deliveredById, draftMap)
      && !hasBookingAfterCall(lead, inboundMs, bookedByCustomer);
  }).sort((a, b) => asTime(leadInboundAt(b)) - asTime(leadInboundAt(a)));
  const seen = new Set();
  return eligible.filter((lead) => {
    const key = waitingPersonKey(lead);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function callServiceLabel(lead) {
  const cleaned = safeAlertName(String(lead?.service_interest || '').replace(/_/g, ' '), '').slice(0, 40);
  return cleaned && !breaksAlertRules(cleaned) ? cleaned : '';
}

const draftSummaryPart = (d) => {
  const who = safeAlertName(d.customer_name, 'Customer');
  const val = estimateDollarValue(d);
  return val > 0 ? `${who} ${formatWholeDollars(val)}` : who;
};

function composeEodCopyFields(drafts, unquotedCalls, moneyPart) {
  if (drafts.length && unquotedCalls.length) {
    const dLabel = drafts.length === 1 ? '1 draft' : `${drafts.length} drafts`;
    const cLabel = unquotedCalls.length === 1 ? '1 unquoted call' : `${unquotedCalls.length} unquoted calls`;
    const parts = [
      ...drafts.slice(0, 2).map(draftSummaryPart),
      ...unquotedCalls.slice(0, Math.max(1, 3 - Math.min(2, drafts.length))).map(leadDisplayName),
    ];
    return {
      action: `${dLabel} + ${cLabel}${moneyPart}`,
      rawWhy: `Quotes waiting at end of day: ${listWords(parts, Math.max(0, drafts.length + unquotedCalls.length - parts.length))}`,
      link: '/admin/estimates?filter=drafts',
    };
  }
  if (unquotedCalls.length) {
    const n = unquotedCalls.length;
    const first = unquotedCalls[0];
    const svc = callServiceLabel(first);
    const parts = unquotedCalls.slice(0, 3).map((c) => (callServiceLabel(c) ? `${leadDisplayName(c)} (${callServiceLabel(c)})` : leadDisplayName(c)));
    return {
      action: n === 1 ? '1 qualified call needs a quote' : `${n} qualified calls need quotes`,
      rawWhy: n === 1
        ? `${leadDisplayName(first)} called${svc ? ` for ${svc}` : ''} with no quote or visit yet`
        : `Qualified callers with no quote or visit yet: ${listWords(parts, Math.max(0, n - parts.length))}`,
      link: n === 1 ? `/admin/leads?lead=${encodeURIComponent(first.id)}` : '/admin/leads',
    };
  }
  const n = drafts.length;
  const parts = drafts.slice(0, 3).map(draftSummaryPart);
  return {
    action: n === 1 ? `1 draft quote unsent${moneyPart}` : `${n} draft quotes unsent${moneyPart}`,
    rawWhy: n === 1 ? `${parts[0]} draft quote has not been sent yet` : `Unsent draft quotes waiting to go out: ${listWords(parts, Math.max(0, n - parts.length))}`,
    link: n === 1 ? `/admin/estimates?editEstimateId=${encodeURIComponent(drafts[0].id)}` : '/admin/estimates?filter=drafts',
  };
}

function composeEodSafe(spec) {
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

function composeUnsentDraftsAlert(drafts = [], unquotedCalls = []) {
  const total = drafts.reduce((sum, d) => sum + estimateDollarValue(d), 0);
  const fields = composeEodCopyFields(drafts, unquotedCalls, total > 0 ? ` (${formatWholeDollars(total)})` : '');
  const spec = {
    area: 'Estimates',
    action: cutAtWord(fields.action, 48),
    why: cutAtWord(fields.rawWhy, MAX_WHY_CHARS),
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'check', id: UNSENT_DRAFTS_KEY_PREFIX },
    doneWhen: 'count_zero',
    link: fields.link,
  };
  const composed = composeEodSafe(spec);
  const detail = [
    ...drafts.map((d) => {
      const val = estimateDollarValue(d);
      const svc = safeAlertName(String(d.service_interest || '').replace(/_/g, ' '), 'Quote').slice(0, 50);
      return `- ${safeAlertName(d.customer_name, 'Customer')} · ${svc}${val > 0 ? ` · ${formatWholeDollars(val)}` : ''}`;
    }),
    ...unquotedCalls.map((c) => `- ${leadDisplayName(c)} · ${callServiceLabel(c) || 'Inbound call'} · unquoted call`),
  ].join('\n');
  return { spec, composed, detail, total: Math.round(total) };
}

async function loadLaterSentEstimates(conn, since, { requireCreatedAfter = true } = {}) {
  const { handedOffWithin, HANDOFF_COLS } = require('./call-commitments');
  const query = conn('estimates')
    .whereNull('archived_at')
    .whereIn('status', ['sent', 'viewed', 'accepted']);
  if (requireCreatedAfter) query.where('created_at', '>', since);
  return handedOffWithin(query, since).select(
    'estimates.customer_id', 'estimates.customer_phone', 'estimates.customer_email',
    'estimates.property_id', 'estimates.address', 'estimates.archived_at', 'estimates.created_at',
    ...HANDOFF_COLS(conn),
  );
}

async function loadBookedVisitsForDrafts(conn, drafts) {
  const customerIds = [...new Set((drafts || []).map((d) => d?.customer_id).filter(Boolean).map(String))];
  const query = customerIds.length ? conn('scheduled_services') : null;
  if (!query || typeof query.whereIn !== 'function' || typeof query.select !== 'function') return new Map();
  const rows = await require('./admin-alert-relevance').whereLiveBooking(query.whereIn('customer_id', customerIds))
    .select(
      'customer_id', 'property_id', 'source_estimate_id', 'created_at',
      'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_state', 'service_address_zip',
    );
  const { attachVisitPropertyAddresses } = require('./lead-estimate-auto-send');
  const hydrated = await attachVisitPropertyAddresses(conn, rows || []);
  const map = new Map();
  for (const r of hydrated) map.set(String(r.customer_id), [...(map.get(String(r.customer_id)) || []), r]);
  return map;
}

async function loadCallLogBySid(conn, leads) {
  const sids = [...new Set((leads || []).map((l) => l?.twilio_call_sid).filter(Boolean).map(String))];
  if (!sids.length) return new Map();
  const rows = await conn('call_log')
    .whereIn('twilio_call_sid', sids)
    .select('twilio_call_sid', 'duration_seconds', 'disposition', 'answered_by', 'source');
  return new Map((rows || []).map((r) => [String(r.twilio_call_sid), r]));
}

async function loadQualifiedInboundCallLeadRows(conn, now) {
  const since = new Date(now.getTime() - UNQUOTED_CALL_MAX_AGE_MS);
  const query = conn('leads')
    .where('lead_type', 'inbound_call')
    .whereIn('status', UNQUOTED_CALL_OPEN_STATUSES)
    .where('is_qualified', true)
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereRaw('COALESCE(first_contact_at, created_at) >= ?', [since])
    .orderByRaw('COALESCE(first_contact_at, created_at) desc')
    .limit(100);
  return excludeInternalTestLeads(query, conn).select(UNQUOTED_CALL_SELECT_COLS);
}

async function loadUnsentDraftsAndUnquotedCalls(conn, now) {
  const since = new Date(now.getTime() - DRAFT_MAX_AGE_MS);
  const [draftRows, sentRows, callLeadRows] = await Promise.all([
    conn('estimates')
      .whereNull('archived_at')
      .whereNull('sent_at')
      .where({ status: 'draft' })
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .limit(100)
      .select('id', 'customer_id', 'customer_name', 'customer_phone', 'customer_email', 'property_id', 'address',
        'service_interest', 'status', 'annual_total', 'onetime_total', 'monthly_total',
        'sent_at', 'archived_at', 'created_at'),
    loadLaterSentEstimates(conn, since, { requireCreatedAfter: false }),
    loadQualifiedInboundCallLeadRows(conn, now),
  ]);
  const [bookedByCustomer, callLogBySid] = await Promise.all([
    loadBookedVisitsForDrafts(conn, [...(draftRows || []), ...(callLeadRows || [])]),
    loadCallLogBySid(conn, callLeadRows),
  ]);
  const drafts = selectUnsentRecentDrafts(draftRows, sentRows, { now, bookedByCustomer });
  const unquotedCalls = selectUnquotedQualifiedCalls(callLeadRows, {
    now,
    callLogBySid,
    activeDrafts: draftRows,
    laterSentEstimates: sentRows,
    bookedByCustomer,
  });
  return { drafts, unquotedCalls };
}

async function retirePreviousUnsentDraftBells(conn, currentKey, now) {
  await NotificationService._private.openToCloser(conn('notifications').where({ recipient_type: 'admin' }), 'unsent-draft-quotes')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${UNSENT_DRAFTS_KEY_PREFIX}:%`])
    .whereRaw("metadata->>'dedupeKey' <> ?", [currentKey])
    .update(NotificationService._private.doneColumns({
      by: 'unsent-draft-quotes',
      resolution: 'Replaced by a newer end-of-day draft quote summary',
      at: now,
      keepExisting: true,
      conn,
    }));
}

const mergeTrackedEodMeta = (incomingDraftIds, incomingCallIds) => (_existing, existingMeta) => {
  const trackedDrafts = [...new Set([...trackedIdsOf(existingMeta || {}, 'tracked_unsent_draft_ids', 'unsent_draft_ids'), ...incomingDraftIds])];
  const trackedCalls = [...new Set([...trackedIdsOf(existingMeta || {}, 'tracked_unquoted_call_lead_ids', 'unquoted_call_lead_ids'), ...incomingCallIds])];
  return { metadata: { ...(trackedDrafts.length ? { tracked_unsent_draft_ids: trackedDrafts } : {}), ...(trackedCalls.length ? { tracked_unquoted_call_lead_ids: trackedCalls } : {}) } };
};

async function runUnsentDraftQuotesAlarm({ now = new Date(), conn = db, calendar = null } = {}) {
  const cal = calendar || await loadOfficeCalendar(conn, now, now);
  const today = etDateString(now);
  if (cal.closed.has(today)) {
    return { skipped: true, reason: 'closed_day', count: 0, alerted: false };
  }
  const { drafts, unquotedCalls } = await loadUnsentDraftsAndUnquotedCalls(conn, now);
  if (!drafts.length && !unquotedCalls.length) {
    await settleUnsentDraftQuotesAlarm({ now, conn });
    return { skipped: false, count: 0, alerted: false };
  }
  const alert = composeUnsentDraftsAlert(drafts, unquotedCalls);
  const dedupeKey = `${UNSENT_DRAFTS_KEY_PREFIX}:${today}`;
  const draftIds = drafts.map((d) => String(d.id));
  const callIds = unquotedCalls.map((c) => String(c.id));
  const metadata = {
    unsent_draft_ids: draftIds,
    total_dollars: alert.total,
    ...(callIds.length ? { unquoted_call_lead_ids: callIds } : {}),
  };
  const notif = await raiseAdminAlert('alert', alert.spec, {
    dedupeKey,
    bell: true,
    refreshOnDedupe: true,
    ringOnRefresh: () => false,
    standingRefresh: mergeTrackedEodMeta(draftIds, callIds),
    detail: alert.detail,
    metadata,
  });
  if (notif?.id && !notif.suppressed) await retirePreviousUnsentDraftBells(conn, dedupeKey, now);
  const alerted = Boolean(notif?.id && !notif.suppressed);
  if (unquotedCalls.length) {
    return {
      skipped: false,
      count: drafts.length + unquotedCalls.length,
      drafts: drafts.length,
      unquotedCalls: unquotedCalls.length,
      total: alert.total,
      alerted,
    };
  }
  return { skipped: false, count: drafts.length, total: alert.total, alerted };
}

async function findStillUnsentListedDrafts(conn, listedIds) {
  if (!listedIds.length) return [];
  const rows = await conn('estimates')
    .whereIn('id', listedIds)
    .select(
      'id', 'customer_id', 'customer_name', 'customer_phone', 'customer_email', 'property_id', 'address',
      'service_interest', 'status', 'annual_total', 'onetime_total', 'monthly_total',
      'sent_at', 'archived_at', 'created_at',
    );
  const candidateDrafts = rows.filter((r) => r && !r.archived_at && !r.sent_at && String(r.status || '').toLowerCase() === 'draft');
  if (!candidateDrafts.length) return [];
  const earliestMs = Math.min(...candidateDrafts.map((d) => asTime(d.created_at)).filter(Number.isFinite));
  const [sentRows, bookedByCustomer] = await Promise.all([
    Number.isFinite(earliestMs) ? loadLaterSentEstimates(conn, new Date(earliestMs)) : [],
    loadBookedVisitsForDrafts(conn, candidateDrafts),
  ]);
  const sentByKey = buildSentByOwnerMap(sentRows);
  return candidateDrafts.filter((d) => isDraftStillUnsent(d, sentByKey, bookedByCustomer));
}

async function findStillUnquotedListedCalls(conn, listedCallIds) {
  if (!listedCallIds.length) return [];
  const rows = await conn('leads').whereIn('id', listedCallIds).select(UNQUOTED_CALL_SELECT_COLS);
  const callLogBySid = await loadCallLogBySid(conn, rows);
  const openCalls = (rows || []).filter((r) => isOpenQualifiedInboundCallRow(r, callLogBySid));
  if (!openCalls.length) return [];
  const earliestMs = Math.min(...openCalls.map((l) => asTime(leadInboundAt(l))).filter(Number.isFinite));
  const [sentRows, bookedByCustomer] = await Promise.all([
    Number.isFinite(earliestMs)
      ? loadLaterSentEstimates(conn, new Date(earliestMs - UNQUOTED_CALL_ESTIMATE_SLACK_MS), { requireCreatedAfter: false })
      : [],
    loadBookedVisitsForDrafts(conn, openCalls),
  ]);
  const sentByKey = buildSentByOwnerMap(sentRows);
  const deliveredById = buildDeliveredByIdMap(sentRows);
  // Creating an unsent draft never settles an unquoted-call alarm — require real quote delivery,
  // a live booked visit, or explicit lead closure/conversion.
  return openCalls.filter((l) => {
    const inboundMs = asTime(leadInboundAt(l));
    return Number.isFinite(inboundMs)
      && !hasQuoteAfterCall(l, inboundMs, sentByKey, deliveredById, null)
      && !hasBookingAfterCall(l, inboundMs, bookedByCustomer);
  });
}

const sameStringList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const asIdList = (val) => (Array.isArray(val) ? val.map(String) : []);
const trackedIdsOf = (meta, trackedField, activeField) => [...new Set([...asIdList(meta[trackedField]), ...asIdList(meta[activeField])])];

function eodSummaryUnchanged(row, meta, stored, alert, nextDraftIds, nextCallIds) {
  if (!sameStringList(asIdList(meta.unsent_draft_ids), nextDraftIds) || !sameStringList(asIdList(meta.unquoted_call_lead_ids), nextCallIds)) return false;
  if (row.title == null && row.body == null) return meta.total_dollars == null || Number(meta.total_dollars) === alert.total;
  return [[row.title, stored.title], [row.body, stored.body], [row.detail ?? null, stored.detail ?? null],
    [row.link ?? null, alert.composed.link ?? null], [Number(meta.total_dollars), alert.total]].every(([a, b]) => a === b);
}

function buildQuietEodRefreshPatch(conn, row, meta, remainingDrafts, remainingCalls, trackedDraftIds, trackedCallIds) {
  const sortedDrafts = sortAndDedupeDrafts(remainingDrafts);
  const alert = composeUnsentDraftsAlert(sortedDrafts, remainingCalls);
  const stored = NotificationService.normalizeAdminText({ category: 'alert', title: alert.composed.headline, body: alert.composed.why, detail: alert.detail });
  const nextDraftIds = sortedDrafts.map((d) => String(d.id));
  const nextCallIds = remainingCalls.map((c) => String(c.id));
  if (eodSummaryUnchanged(row, meta, stored, alert, nextDraftIds, nextCallIds)) return null;
  const metaPatch = {
    unsent_draft_ids: nextDraftIds, total_dollars: alert.total,
    ...(trackedDraftIds.length ? { tracked_unsent_draft_ids: trackedDraftIds } : {}),
    ...(trackedCallIds.length ? { tracked_unquoted_call_lead_ids: trackedCallIds } : {}),
    ...(nextCallIds.length ? { unquoted_call_lead_ids: nextCallIds } : {}),
  };
  const metadata = nextCallIds.length
    ? conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(metaPatch)])
    : conn.raw("(COALESCE(metadata, '{}'::jsonb) - 'unquoted_call_lead_ids') || ?::jsonb", [JSON.stringify(metaPatch)]);
  return { title: stored.title, body: stored.body, detail: stored.detail ?? null, link: alert.composed.link, metadata };
}

function settledEodResolution(listedDrafts, listedCalls) {
  if (listedDrafts.length && listedCalls.length) return 'All listed draft quotes and unquoted calls were resolved';
  return listedCalls.length ? 'All listed unquoted calls were quoted or closed' : 'All listed draft quotes were sent or cleared';
}

const closeOpenEodBell = (conn, id, resolution, now) => conn('notifications').where({ id }).whereNull('done_at').update(
  NotificationService._private.doneColumns({ by: 'unsent-draft-quotes', resolution, at: now, keepExisting: true, conn }),
);

async function settleOneEodBell(conn, row, ctx) {
  const meta = parseMeta(row.metadata);
  const key = String(meta.dedupeKey || '');
  if (ctx.newestDatedKey && key && key < ctx.newestDatedKey) {
    await closeOpenEodBell(conn, row.id, 'Replaced by a newer end-of-day draft quote summary', ctx.now);
    return 'closed';
  }
  const listed = trackedIdsOf(meta, 'tracked_unsent_draft_ids', 'unsent_draft_ids');
  const listedCalls = trackedIdsOf(meta, 'tracked_unquoted_call_lead_ids', 'unquoted_call_lead_ids');
  if (!listed.length && !listedCalls.length) {
    if (await ctx.hasFallbackPending()) return 'open';
    await closeOpenEodBell(conn, row.id, settledEodResolution(listed, listedCalls), ctx.now);
    return 'closed';
  }
  const remainingDrafts = listed.map((id) => ctx.draftById.get(id)).filter(Boolean);
  const remainingCalls = listedCalls.map((id) => ctx.callById.get(id)).filter(Boolean);
  if (!remainingDrafts.length && !remainingCalls.length) {
    await closeOpenEodBell(conn, row.id, settledEodResolution(listed, listedCalls), ctx.now);
    return 'closed';
  }
  const patch = buildQuietEodRefreshPatch(conn, row, meta, remainingDrafts, remainingCalls, listed, listedCalls);
  if (!patch) return 'open';
  return (await conn('notifications').where({ id: row.id }).whereNull('done_at').update(patch)) ? 'refreshed' : 'open';
}

async function settleUnsentDraftQuotesAlarm({ now = new Date(), conn = db } = {}) {
  const openRows = await conn('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${UNSENT_DRAFTS_KEY_PREFIX}:%`]).select('id', 'title', 'body', 'detail', 'link', 'metadata');
  if (!openRows.length) return { checked: 0, closed: 0 };
  const datedKeys = openRows.map((r) => String(parseMeta(r.metadata).dedupeKey || '')).filter((k) => k.startsWith(`${UNSENT_DRAFTS_KEY_PREFIX}:`));
  const newestDatedKey = datedKeys.length > 1 ? [...datedKeys].sort().at(-1) : null;
  const uniqueTrackedIds = (t, a) => [...new Set(openRows.flatMap((r) => trackedIdsOf(parseMeta(r.metadata), t, a)))];
  const [stillUnsentDrafts, stillUnquotedCalls] = await Promise.all([
    findStillUnsentListedDrafts(conn, uniqueTrackedIds('tracked_unsent_draft_ids', 'unsent_draft_ids')),
    findStillUnquotedListedCalls(conn, uniqueTrackedIds('tracked_unquoted_call_lead_ids', 'unquoted_call_lead_ids')),
  ]);
  let fallbackHasPending = null;
  const ctx = {
    now, newestDatedKey,
    draftById: new Map(stillUnsentDrafts.map((d) => [String(d.id), d])),
    callById: new Map(stillUnquotedCalls.map((c) => [String(c.id), c])),
    hasFallbackPending: async () => {
      if (fallbackHasPending === null) {
        const current = await loadUnsentDraftsAndUnquotedCalls(conn, now);
        fallbackHasPending = current.drafts.length > 0 || current.unquotedCalls.length > 0;
      }
      return fallbackHasPending;
    },
  };
  let closed = 0;
  let refreshed = 0;
  for (const row of openRows) {
    const outcome = await settleOneEodBell(conn, row, ctx);
    if (outcome === 'closed') closed += 1;
    else if (outcome === 'refreshed') refreshed += 1;
  }
  return { checked: openRows.length, closed, ...(refreshed ? { refreshed } : {}) };
}

module.exports = {
  runLeadSpeedSlaAlarm,
  leadsForList,
  loadOfficeCalendar,
  runUnsentDraftQuotesAlarm,
  settleUnsentDraftQuotesAlarm,
  selectOverdueDigitalLeads,
  selectUnsentRecentDrafts,
  selectUnquotedQualifiedCalls,
  composeLeadSpeedAlert,
  composeUnsentDraftsAlert,
  leadSpeedDueAt,
  isWithinOfficeHoursET,
  DIGITAL_LEAD_CHANNELS,
  LEAD_SLA_ROLLING_KEY,
  UNSENT_DRAFTS_KEY_PREFIX,
  UNQUOTED_CALL_MAX_AGE_MS,
  buildSentByOwnerMap,
  isSupersededBySamePropertySend,
  isCustomerBookedAfterDraft,
  isDuplicateDraftForSameOwnerAndProperty,
  loadLaterSentEstimates,
  loadBookedVisitsForDrafts,
};
