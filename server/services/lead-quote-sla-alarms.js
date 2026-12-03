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
 *   2. 5:30 PM ET Unsent-Draft Quotes: one daily internal admin bell when any
 *      recent non-archived draft quote (15 min–7d old, unsuperseded) sits
 *      unsent at end of shift. Auto-closes once every listed draft is genuinely
 *      sent, archived, or superseded by a newer sent/accepted quote.
 */

const db = require('../models/db');
const NotificationService = require('./notification-service');
const { etDateString, etParts, addETDays } = require('../utils/datetime-et');
const { stripEmoji } = require('../utils/strip-emoji');
const { isInternalTestCustomerId, INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { excludeInternalTestLeads, waitingPersonKey } = require('./lead-waiting-queue');
const { raiseAdminAlert, composeAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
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
  return cleaned || fallback;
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

async function publishLeadSpeedBell(conn, unworked, now, { judgeLeadsFn = null } = {}) {
  const latest = await loadLatestLeadSpeedBell(conn);
  const meta = parseMeta(latest?.metadata);
  // Preserve shown IDs even when an admin manually marked the bell Done (done_at set,
  // meta.emptied unset) so unchanged overdue leads never re-ring every 5 minutes.
  const shown = latest && !meta.emptied ? (meta.overdue_lead_ids || []).map(String) : [];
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
    metadata: JSON.stringify({ ...meta, ...alert.metadata, overdue_lead_ids: ids }),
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
  eligible.sort((a, b) => estimateDollarValue(b) - estimateDollarValue(a) || asTime(b.created_at) - asTime(a.created_at));
  const out = [];
  for (const draft of eligible) {
    if (out.some((kept) => isDuplicateDraftForSameOwnerAndProperty(draft, kept))) continue;
    out.push(draft);
  }
  return out;
}

function formatWholeDollars(amount) {
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}

function composeUnsentDraftsAlert(drafts) {
  const count = drafts.length;
  const total = drafts.reduce((sum, d) => sum + estimateDollarValue(d), 0);
  const moneyPart = total > 0 ? ` (${formatWholeDollars(total)})` : '';
  const action = count === 1
    ? `1 draft quote unsent${moneyPart}`
    : `${count} draft quotes unsent${moneyPart}`;
  const summaryParts = drafts.slice(0, 3).map((d) => {
    const who = safeAlertName(d.customer_name, 'Customer');
    const val = estimateDollarValue(d);
    return val > 0 ? `${who} ${formatWholeDollars(val)}` : who;
  });
  const extra = Math.max(0, count - summaryParts.length);
  const rawWhy = count === 1
    ? `${summaryParts[0]} draft quote has not been sent yet`
    : `Unsent draft quotes waiting to go out: ${listWords(summaryParts, extra)}`;
  const link = count === 1
    ? `/admin/estimates?editEstimateId=${encodeURIComponent(drafts[0].id)}`
    : '/admin/estimates?filter=drafts';
  const spec = {
    area: 'Estimates',
    action: cutAtWord(action, 48),
    why: cutAtWord(rawWhy, MAX_WHY_CHARS),
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'check', id: UNSENT_DRAFTS_KEY_PREFIX },
    doneWhen: 'count_zero',
    link,
  };
  const composed = composeAdminAlert(spec);
  const detail = drafts.map((d) => {
    const who = safeAlertName(d.customer_name, 'Customer');
    const svc = safeAlertName(d.service_interest, 'Quote').slice(0, 50);
    const val = estimateDollarValue(d);
    return `- ${who} · ${svc}${val > 0 ? ` · ${formatWholeDollars(val)}` : ''}`;
  }).join('\n');
  return { spec, composed, detail, total: Math.round(total) };
}

async function loadLaterSentEstimates(conn, since) {
  const { handedOffWithin, HANDOFF_COLS } = require('./call-commitments');
  return handedOffWithin(
    conn('estimates')
      .whereNull('archived_at')
      .whereIn('status', ['sent', 'viewed', 'accepted'])
      .where('created_at', '>', since),
    since,
  ).select(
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
    .select('customer_id', 'property_id', 'source_estimate_id', 'created_at');
  const map = new Map();
  for (const r of rows || []) map.set(String(r.customer_id), [...(map.get(String(r.customer_id)) || []), r]);
  return map;
}

async function loadUnsentDrafts(conn, now) {
  const since = new Date(now.getTime() - DRAFT_MAX_AGE_MS);
  const [draftRows, sentRows] = await Promise.all([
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
    loadLaterSentEstimates(conn, since),
  ]);
  const bookedByCustomer = await loadBookedVisitsForDrafts(conn, draftRows);
  return selectUnsentRecentDrafts(draftRows, sentRows, { now, bookedByCustomer });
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

async function runUnsentDraftQuotesAlarm({ now = new Date(), conn = db, calendar = null } = {}) {
  const cal = calendar || await loadOfficeCalendar(conn, now, now);
  const today = etDateString(now);
  if (cal.closed.has(today)) {
    return { skipped: true, reason: 'closed_day', count: 0, alerted: false };
  }
  const drafts = await loadUnsentDrafts(conn, now);
  if (!drafts.length) {
    await settleUnsentDraftQuotesAlarm({ now, conn });
    return { skipped: false, count: 0, alerted: false };
  }
  const alert = composeUnsentDraftsAlert(drafts);
  const dedupeKey = `${UNSENT_DRAFTS_KEY_PREFIX}:${today}`;
  const notif = await raiseAdminAlert('alert', alert.spec, {
    dedupeKey,
    bell: true,
    refreshOnDedupe: true,
    ringOnRefresh: false,
    detail: alert.detail,
    metadata: { unsent_draft_ids: drafts.map((d) => String(d.id)), total_dollars: alert.total },
  });
  if (notif?.id && !notif.suppressed) await retirePreviousUnsentDraftBells(conn, dedupeKey, now);
  return { skipped: false, count: drafts.length, total: alert.total, alerted: Boolean(notif?.id && !notif.suppressed) };
}

async function findStillUnsentListedDraftIds(conn, listedIds) {
  if (!listedIds.length) return new Set();
  const rows = await conn('estimates')
    .whereIn('id', listedIds)
    .select('id', 'customer_id', 'customer_name', 'customer_phone', 'customer_email', 'property_id', 'address', 'status', 'sent_at', 'archived_at', 'created_at');
  const candidateDrafts = rows.filter((r) => r && !r.archived_at && !r.sent_at && String(r.status || '').toLowerCase() === 'draft');
  if (!candidateDrafts.length) return new Set();
  const earliestMs = Math.min(...candidateDrafts.map((d) => asTime(d.created_at)).filter(Number.isFinite));
  const [sentRows, bookedByCustomer] = await Promise.all([
    Number.isFinite(earliestMs) ? loadLaterSentEstimates(conn, new Date(earliestMs)) : [],
    loadBookedVisitsForDrafts(conn, candidateDrafts),
  ]);
  const sentByKey = buildSentByOwnerMap(sentRows);
  return new Set(candidateDrafts.filter((d) => isDraftStillUnsent(d, sentByKey, bookedByCustomer)).map((d) => String(d.id)));
}

async function settleUnsentDraftQuotesAlarm({ now = new Date(), conn = db } = {}) {
  const openRows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${UNSENT_DRAFTS_KEY_PREFIX}:%`])
    .select('id', 'metadata');
  if (!openRows.length) return { checked: 0, closed: 0 };

  const datedKeys = openRows
    .map((row) => String(parseMeta(row.metadata).dedupeKey || ''))
    .filter((key) => key.startsWith(`${UNSENT_DRAFTS_KEY_PREFIX}:`));
  const newestDatedKey = datedKeys.length > 1 ? [...datedKeys].sort().at(-1) : null;

  const allListedIds = [...new Set(openRows.flatMap((row) => {
    const ids = parseMeta(row.metadata).unsent_draft_ids;
    return Array.isArray(ids) ? ids.map(String) : [];
  }))];
  const stillUnsentIds = await findStillUnsentListedDraftIds(conn, allListedIds);
  let fallbackHasUnsent = null;
  let closed = 0;

  for (const row of openRows) {
    const meta = parseMeta(row.metadata);
    const key = String(meta.dedupeKey || '');
    if (newestDatedKey && key && key < newestDatedKey) {
      await conn('notifications').where({ id: row.id }).whereNull('done_at').update(
        NotificationService._private.doneColumns({
          by: 'unsent-draft-quotes',
          resolution: 'Replaced by a newer end-of-day draft quote summary',
          at: now,
          keepExisting: true,
          conn,
        }),
      );
      closed += 1;
      continue;
    }
    const listed = Array.isArray(meta.unsent_draft_ids) ? meta.unsent_draft_ids.map(String) : [];
    let stillUnsent = false;
    if (listed.length) {
      stillUnsent = listed.some((id) => stillUnsentIds.has(id));
    } else {
      if (fallbackHasUnsent === null) fallbackHasUnsent = (await loadUnsentDrafts(conn, now)).length > 0;
      stillUnsent = fallbackHasUnsent;
    }
    if (!stillUnsent) {
      await conn('notifications').where({ id: row.id }).whereNull('done_at').update(
        NotificationService._private.doneColumns({
          by: 'unsent-draft-quotes',
          resolution: 'All listed draft quotes were sent or cleared',
          at: now,
          keepExisting: true,
          conn,
        }),
      );
      closed += 1;
    }
  }
  return { checked: openRows.length, closed };
}

module.exports = {
  runLeadSpeedSlaAlarm,
  runUnsentDraftQuotesAlarm,
  settleUnsentDraftQuotesAlarm,
  selectOverdueDigitalLeads,
  selectUnsentRecentDrafts,
  composeLeadSpeedAlert,
  composeUnsentDraftsAlert,
  leadSpeedDueAt,
  isWithinOfficeHoursET,
  DIGITAL_LEAD_CHANNELS,
  LEAD_SLA_ROLLING_KEY,
  UNSENT_DRAFTS_KEY_PREFIX,
};
