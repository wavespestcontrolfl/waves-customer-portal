'use strict';

/**
 * Outbound Comms Catcher ($0/mo, zero AI, read-only across SMS, email, and calls;
 * owner 2026-12-19, 3-week trial ending 2027-01-09 ET, kill switch OUTBOUND_COMMS_CATCHER=off).
 * Flags: (1) auto scheduling SMS/email <=2h after manual SMS or human call,
 * (2) 2+ auto scheduling/identical texts to same phone <=5m, (3) customer confusion reply <=2h.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { excludeRecruitingSmsLog } = require('../utils/recruiting-thread-scope');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isInternalTestContact } = require('./internal-test-customers');
const {
  operatorReply, smsContactSelects, personCallBack, callContactSelects,
} = require('./staff-contact');
const { redactedWords } = require('./admin-alert-names');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const { etDateString, formatETTime } = require('../utils/datetime-et');

const TRIAL_END_ET = '2027-01-09';
const JOB_NAME = 'outbound-comms-catcher';
const KEY_PREFIX = 'outbound-comms-catcher:';
const STANDING_DEDUPE_KEY = `${KEY_PREFIX}open`;
const CATEGORY = 'alert';
const AREA = 'Comms';
const SMS_LINK = '/admin/communications#tab=sms';

const SCHEDULING_SMS_TYPES = new Set([
  'reschedule_series_confirmation',
  'appointment_rescheduled',
  'confirmation',
  'appointment_confirmation',
  'appointment_recurring_placement_confirmed',
  'appointment_cancelled',
  'appointment_series_cancelled',
]);
const REMINDER_SMS_TYPES = new Set(['appointment_reminder', 'reminder_72h']);
const SCHEDULING_EMAIL_KEYS = new Set([
  'appointment.rescheduled',
  'appointment.rescheduled_day',
  'appointment.confirmation',
  'appointment.confirmation_day',
  'appointment.cancelled',
]);

function isSchedulingSmsType(messageType) {
  const t = String(messageType || '');
  return SCHEDULING_SMS_TYPES.has(t) || t.startsWith('rain_out_moved');
}

function isReminderOrSchedulingSmsType(messageType) {
  const t = String(messageType || '');
  return isSchedulingSmsType(t) || REMINDER_SMS_TYPES.has(t);
}

function sameCustomerOrUnknown(aId, bId) {
  return !aId || !bId || String(aId) === String(bId);
}

const BURST_EXCLUDED_TYPES = new Set(['manual', 'tech_en_route', 'tech_arrived']);
const DELIVERED_SMS_STATUSES = new Set(['sent', 'delivered', 'received']);
const UNANSWERED_CALL_VALUES = new Set(['missed', 'voicemail', 'unknown', 'machine_start', 'machine_end_beep', 'machine_end_silence', 'machine_end_other', 'fax']);
const UNANSWERED_STATUSES = new Set(['no-answer', 'busy', 'canceled', 'failed']);
const UNANSWERED_OUTCOMES = new Set(['voicemail', 'missed', 'spam']);
const CONFUSION_REPLY_RE = /\b(what time|which time|thought you said|thought it was|didn'?t we|already cancel(?:led|ed)?|wrong day|wrong time|confused|we just agreed|you just said|we moved)\b/i;

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const STALE_HEALTH_MS = 36 * 60 * 60 * 1000;
const MIN_REAL_CALL_SECONDS = 20;

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function last10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function shortCustomerName(row, fallback = 'Customer') {
  const first = String(row?.first_name || '').trim();
  const last = String(row?.last_name || '').trim();
  if (first && last) return `${first} ${last[0].toUpperCase()}.`;
  return first || fallback;
}

function cleanLabel(messageType) {
  return String(messageType || 'automated message').replace(/_/g, ' ').replace(/\./g, ' ');
}

function safeExcerpt(body) {
  return redactedWords(String(body || '').replace(/\s+/g, ' ').trim()).slice(0, 120);
}

function trialActive(now = new Date(), env = process.env) {
  if (String(env.OUTBOUND_COMMS_CATCHER || '').toLowerCase() === 'off') return false;
  const endDate = String(env.OUTBOUND_COMMS_CATCHER_END_ET || TRIAL_END_ET).trim();
  return etDateString(now) <= endDate;
}

function toMs(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function isConfusionReply(body) {
  const text = String(body || '').trim();
  return text.length > 0 && text.length <= 320 && CONFUSION_REPLY_RE.test(text);
}

function isPushDelivery(row) {
  return String(row.from_phone || '').toLowerCase() === 'push'
    || row.push_channel === true
    || String(parseMeta(row.metadata).channel || '').toLowerCase() === 'push';
}

// Excludes queue parents with any provider twin (incl. failed/push), then keeps delivered non-push SMS.
function withoutQueueParents(rows) {
  const parentIds = new Set();
  for (const row of rows) {
    const parent = parseMeta(row.metadata).scheduled_sms_log_id;
    if (parent) parentIds.add(String(parent));
  }
  return rows.filter((row) => !parentIds.has(String(row.id))
    && !isPushDelivery(row)
    && DELIVERED_SMS_STATUSES.has(String(row.status || 'sent').toLowerCase()));
}

// Human calls only: inbound answered_by='human' >=20s, or canonical staff-contact personCallBack for outbound.
function isHumanAnsweredCall(call) {
  if (String(call.direction || '').startsWith('outbound')) {
    return personCallBack(call);
  }
  const status = String(call.status || '').toLowerCase();
  const ans = String(call.answered_by || '').toLowerCase();
  const outcome = String(call.call_outcome || '').toLowerCase();
  if (UNANSWERED_STATUSES.has(status) || UNANSWERED_CALL_VALUES.has(ans) || UNANSWERED_OUTCOMES.has(outcome)) return false;
  return ans === 'human' && Number(call.duration_seconds || 0) >= MIN_REAL_CALL_SECONDS;
}

function personKeysOf(customerId, phone) {
  const keys = [];
  if (customerId) keys.push(`c:${customerId}`);
  const tail = last10(phone);
  if (tail) keys.push(`p:${tail}`);
  return keys;
}

function phoneKeyOf(row) {
  const phone = row.direction === 'inbound' ? row.from_phone : row.to_phone;
  const tail = last10(phone);
  if (tail) return `p:${tail}`;
  return row.customer_id ? `c:${row.customer_id}` : null;
}

function collectCallTouches(callRows, addTouch) {
  for (const call of callRows) {
    const startMs = toMs(call.created_at);
    if (!Number.isFinite(startMs) || !isHumanAnsweredCall(call)) continue;
    const endMs = startMs + Math.max(0, Number(call.duration_seconds || 0)) * 1000;
    const phone = String(call.direction || '').startsWith('outbound') ? call.to_phone : call.from_phone;
    addTouch(personKeysOf(call.customer_id, phone), { ms: endMs, label: 'phone call', customerId: call.customer_id || null });
  }
}

function isManualHumanSms(row) {
  return operatorReply(row) && !isReminderOrSchedulingSmsType(row.message_type);
}

function collectTouchesAndSms(rawSmsRows, callRows) {
  const smsRows = withoutQueueParents(rawSmsRows);
  const humanTouchesByKey = new Map();
  const addTouch = (keys, touch) => {
    for (const k of keys) {
      if (!humanTouchesByKey.has(k)) humanTouchesByKey.set(k, []);
      humanTouchesByKey.get(k).push(touch);
    }
  };
  const outboundAutoSms = [];
  const inboundSms = [];

  for (const row of smsRows) {
    const ms = toMs(row.created_at);
    if (!Number.isFinite(ms)) continue;
    const pKey = phoneKeyOf(row);
    if (!pKey) continue;
    const phone = row.direction === 'inbound' ? row.from_phone : row.to_phone;
    const item = { ...row, _ms: ms, _phoneKey: pKey, _keys: personKeysOf(row.customer_id, phone) };
    if (row.direction === 'inbound') inboundSms.push(item);
    else if (isManualHumanSms(row)) addTouch(item._keys, { ms, label: 'manual text', customerId: row.customer_id || null });
    else if (!BURST_EXCLUDED_TYPES.has(String(row.message_type || ''))) outboundAutoSms.push(item);
  }

  collectCallTouches(callRows, addTouch);
  return { humanTouchesByKey, outboundAutoSms, inboundSms };
}

function findMatchingTouch(keys, customerId, atMs, humanTouchesByKey) {
  for (const k of keys) {
    const hit = (humanTouchesByKey.get(k) || []).find(
      (t) => sameCustomerOrUnknown(customerId, t.customerId) && atMs >= t.ms && atMs - t.ms <= TWO_HOURS_MS,
    );
    if (hit) return hit;
  }
  return null;
}

function findSmsAfterHumanClashes(outboundAutoSms, humanTouchesByKey, windowStartMs, pushFinding) {
  for (const auto of outboundAutoSms) {
    if (auto._ms < windowStartMs || !isSchedulingSmsType(auto.message_type)) continue;
    const hit = findMatchingTouch(auto._keys, auto.customer_id, auto._ms, humanTouchesByKey);
    if (!hit) continue;
    const mins = Math.max(1, Math.round((auto._ms - hit.ms) / 60000));
    pushFinding(`clash:sms:${auto.id}`, {
      issueKey: `clash:sms:${auto.id}`,
      kind: 'auto_after_human',
      customer: shortCustomerName(auto),
      at: auto.created_at,
      summary: `${cleanLabel(auto.message_type)} text sent ${mins}m after ${hit.label}`,
      detail: safeExcerpt(auto.message_body),
    });
  }
}

function findEmailAfterHumanClashes(emailRows, humanTouchesByKey, windowStartMs, pushFinding) {
  for (const email of emailRows) {
    const ms = toMs(email.created_at);
    if (!Number.isFinite(ms) || ms < windowStartMs || !SCHEDULING_EMAIL_KEYS.has(String(email.template_key || ''))) continue;
    const hit = findMatchingTouch(personKeysOf(email.recipient_id, email.phone), email.recipient_id, ms, humanTouchesByKey);
    if (!hit) continue;
    const mins = Math.max(1, Math.round((ms - hit.ms) / 60000));
    pushFinding(`clash:email:${email.id}`, {
      issueKey: `clash:email:${email.id}`,
      kind: 'auto_after_human',
      customer: shortCustomerName(email),
      at: email.created_at,
      summary: `${cleanLabel(email.template_key)} email sent ${mins}m after ${hit.label}`,
      detail: `Template ${cleanLabel(email.template_key)}`,
    });
  }
}

function normalizedBody(body) {
  return String(body || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

// Tracks latest identical normalized body and latest scheduling SMS per phone <=5m even across intervening messages.
function findAutoSmsBursts(autoByPhone, windowStartMs, pushFinding) {
  for (const [pKey, list] of autoByPhone.entries()) {
    list.sort((a, b) => a._ms - b._ms);
    const lastByBody = new Map();
    let lastScheduling = null;

    for (const curr of list) {
      const type = String(curr.message_type || '');
      const bodyKey = normalizedBody(curr.message_body);
      const isSched = isReminderOrSchedulingSmsType(type);
      const prevSame = bodyKey ? lastByBody.get(bodyKey) : null;
      const sameHit = prevSame && curr._ms - prevSame._ms <= FIVE_MINUTES_MS ? prevSame : null;
      const schedHit = isSched && lastScheduling && curr._ms - lastScheduling._ms <= FIVE_MINUTES_MS ? lastScheduling : null;
      const match = sameHit || schedHit;

      if (match && curr._ms >= windowStartMs) {
        const key = `burst:${pKey}:${match.id}:${curr.id}`;
        pushFinding(key, {
          issueKey: key,
          kind: 'auto_sms_burst',
          customer: shortCustomerName(curr),
          at: curr.created_at,
          summary: `2+ automated texts (${cleanLabel(match.message_type)} and ${cleanLabel(type)}) within 5m`,
          detail: safeExcerpt(curr.message_body),
        });
      }
      if (bodyKey) lastByBody.set(bodyKey, curr);
      if (isSched) lastScheduling = curr;
    }
  }
}

function sameWavesLine(inboundToPhone, autoFromPhone) {
  const a = last10(inboundToPhone);
  const b = last10(autoFromPhone);
  return !a || !b || a === b;
}

function findCustomerConfusionReplies(inboundSms, autoByPhone, windowStartMs, pushFinding) {
  for (const inbound of inboundSms) {
    if (inbound._ms < windowStartMs || !isConfusionReply(inbound.message_body)) continue;
    const candidates = (autoByPhone.get(inbound._phoneKey) || []).filter((a) => isReminderOrSchedulingSmsType(a.message_type)
      && sameCustomerOrUnknown(inbound.customer_id, a.customer_id)
      && sameWavesLine(inbound.to_phone, a.from_phone)
      && inbound._ms >= a._ms
      && inbound._ms - a._ms <= TWO_HOURS_MS);
    if (!candidates.length) continue;
    candidates.sort((a, b) => b._ms - a._ms);
    const prior = candidates[0];
    const key = `question:${inbound.id}`;
    pushFinding(key, {
      issueKey: key,
      kind: 'customer_question_after_auto',
      customer: shortCustomerName(inbound),
      at: inbound.created_at,
      summary: `Customer asked after ${cleanLabel(prior.message_type)}`,
      detail: safeExcerpt(inbound.message_body),
    });
  }
}

function detectOutboundCommsIssues({ smsRows = [], emailRows = [], callRows = [], windowStartMs = 0 } = {}) {
  const findings = [];
  const seenKeys = new Set();
  const pushFinding = (key, item) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(item);
  };

  const { humanTouchesByKey, outboundAutoSms, inboundSms } = collectTouchesAndSms(smsRows, callRows);
  const autoByPhone = new Map();
  for (const auto of outboundAutoSms) {
    if (!autoByPhone.has(auto._phoneKey)) autoByPhone.set(auto._phoneKey, []);
    autoByPhone.get(auto._phoneKey).push(auto);
  }

  findCustomerConfusionReplies(inboundSms, autoByPhone, windowStartMs, pushFinding);
  findSmsAfterHumanClashes(outboundAutoSms, humanTouchesByKey, windowStartMs, pushFinding);
  findEmailAfterHumanClashes(emailRows, humanTouchesByKey, windowStartMs, pushFinding);
  findAutoSmsBursts(autoByPhone, windowStartMs, pushFinding);
  findings.sort((a, b) => {
    const aQ = a.kind === 'customer_question_after_auto' ? 0 : 1;
    const bQ = b.kind === 'customer_question_after_auto' ? 0 : 1;
    if (aQ !== bQ) return aQ - bQ;
    return toMs(b.at) - toMs(a.at);
  });
  return findings;
}

function notTestContact(row, phoneField = null) {
  if (parseMeta(row.metadata).to_owner_phone_at_send === true) return false;
  if (isInternalTestContact({
    customerId: row.customer_id || row.recipient_id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
  })) return false;
  if (phoneField && row[phoneField] && isInternalTestContact({ phone: row[phoneField] })) return false;
  return true;
}

async function loadWindowInputs(conn, { lookbackStart, contextStart }) {
  const smsBase = excludeRecruitingSmsLog(
    excludeUnresolvedSendReservations(conn('sms_log as s'), 's', { keepNeverSent: true }),
    's.message_type',
  );
  // Load all statuses so failed/undelivered provider twins strip their sent queue parent
  // inside withoutQueueParents before filtering down to delivered SMS rows.
  const smsQuery = smsBase
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.created_at', '>=', contextStart)
    .orderBy('s.created_at', 'asc')
    .select(
      's.id', 's.customer_id', 's.direction', 's.from_phone', 's.to_phone',
      's.status', 's.message_type', 's.message_body', 's.metadata', 's.created_at',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
      ...smsContactSelects(conn, 's'),
    );

  // Include calls that started up to 30m before contextStart so long calls ending inside the window still match.
  const callContextStart = new Date(contextStart.getTime() - 30 * 60 * 1000);
  const callQuery = whereNotSandboxCall(conn('call_log as cl'))
    .leftJoin('customers as c', 'c.id', 'cl.customer_id')
    .where('cl.created_at', '>=', callContextStart)
    .where('cl.duration_seconds', '>=', MIN_REAL_CALL_SECONDS)
    .select(
      'cl.id', 'cl.customer_id', 'cl.direction', 'cl.from_phone', 'cl.to_phone',
      'cl.status', 'cl.answered_by', 'cl.call_outcome', 'cl.duration_seconds', 'cl.created_at',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
      ...callContactSelects(conn, 'cl'),
    );

  // email_messages.recipient_id is varchar while customers.id is uuid — cast explicitly.
  // Use COALESCE(e.sent_at, e.created_at) so retried emails match their actual send time.
  const emailQuery = conn('email_messages as e')
    .leftJoin('customers as c', conn.raw('c.id::text = e.recipient_id'))
    .whereRaw('COALESCE(e.sent_at, e.created_at) >= ?', [lookbackStart])
    .where('e.recipient_type', 'customer')
    .whereIn('e.status', ['sent', 'delivered'])
    .whereIn('e.template_key', [...SCHEDULING_EMAIL_KEYS])
    .select(
      'e.id', 'e.recipient_id', 'e.template_key',
      conn.raw('COALESCE(e.sent_at, e.created_at) AS created_at'),
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
    );

  const [rawSms, rawCalls, rawEmails] = await Promise.all([smsQuery, callQuery, emailQuery]);

  return {
    smsRows: rawSms.filter((r) => notTestContact(r, r.direction === 'inbound' ? 'from_phone' : 'to_phone')),
    callRows: rawCalls.filter((r) => notTestContact(r, String(r.direction || '').startsWith('outbound') ? 'to_phone' : 'from_phone')),
    emailRows: rawEmails.filter((r) => notTestContact(r)),
  };
}

// Loads issue keys dismissed by a person across rolling ET dates (excludes auto-closed rows).
async function loadReviewedIssueKeys(conn, since) {
  const reviewed = new Set();
  const rows = await conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${KEY_PREFIX}%`])
    .whereRaw("COALESCE(done_by, '') <> ?", [JOB_NAME])
    .whereNotNull('done_at')
    .where('done_at', '>=', since)
    .select('metadata');
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    const keys = Array.isArray(meta.itemKeys) ? meta.itemKeys : meta.issueKeys;
    if (Array.isArray(keys)) keys.forEach((k) => reviewed.add(String(k)));
  }
  return reviewed;
}

async function closeOpenCatcherAlerts(conn, now) {
  const { doneColumns } = NotificationService._private;
  // Close ONLY currently open rows (done_at IS NULL) so person-dismissed rows keep their done_by evidence.
  return conn('notifications')
    .where({ recipient_type: 'admin' })
    .whereNull('done_at')
    .whereRaw("metadata->>'dedupeKey' = ?", [STANDING_DEDUPE_KEY])
    .update(doneColumns({
      by: JOB_NAME,
      resolution: 'No open outbound-comms issues remain in the last 24h',
      at: now,
      keepExisting: true,
      conn,
    }));
}

async function runOutboundCommsCatcher({ conn = defaultDb, now = new Date(), lookbackHours = 24, env = process.env } = {}) {
  if (!trialActive(now, env)) {
    const reason = String(env.OUTBOUND_COMMS_CATCHER || '').toLowerCase() === 'off' ? 'disabled' : 'trial_ended';
    return { skipped: reason, checked: 0, issues: 0 };
  }

  const windowStartMs = now.getTime() - lookbackHours * 60 * 60 * 1000;
  const inputs = await loadWindowInputs(conn, {
    lookbackStart: new Date(windowStartMs),
    contextStart: new Date(windowStartMs - TWO_HOURS_MS),
  });
  const allIssues = detectOutboundCommsIssues({ ...inputs, windowStartMs });
  const dedupeKey = STANDING_DEDUPE_KEY;
  const reviewedKeys = await loadReviewedIssueKeys(conn, new Date(windowStartMs - 24 * 60 * 60 * 1000));
  const issues = allIssues.filter((item) => !reviewedKeys.has(item.issueKey));
  const checkedAuto = withoutQueueParents(inputs.smsRows)
    .filter((r) => r.direction === 'outbound' && !isManualHumanSms(r) && toMs(r.created_at) >= windowStartMs).length
    + inputs.emailRows.length;

  if (!issues.length) {
    await closeOpenCatcherAlerts(conn, now);
    return { outcome: 'clean', checked: checkedAuto, issues: 0 };
  }

  const top = issues.slice(0, 8);
  const displayedKeys = top.map((i) => i.issueKey);
  const bullets = top.map((item) => {
    const dt = new Date(item.at);
    const when = Number.isNaN(dt.getTime()) ? '' : `${formatETTime(dt)} `;
    return `- ${when}${item.customer}: ${item.summary} ("${item.detail}")`;
  });
  const action = cutAtWord(`Review ${issues.length} outbound ${issues.length === 1 ? 'message' : 'messages'}`, MAX_HEADLINE_CHARS - AREA.length - 3);
  const why = cutAtWord(`${top[0].customer} had ${top[0].summary}`, MAX_WHY_CHARS);

  const notif = await raiseAdminAlert(CATEGORY, {
    area: AREA,
    action,
    why,
    severity: 'needs-you',
    link: SMS_LINK,
    subject: { type: 'check', id: JOB_NAME },
    doneWhen: 'reviewed',
    who: 'person',
  }, {
    dedupeKey,
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    refreshOnlyOpen: true,
    ringOnRefresh: (_existing, existingMeta) => {
      const prev = new Set(Array.isArray(existingMeta?.itemKeys) ? existingMeta.itemKeys : []);
      return displayedKeys.some((k) => !prev.has(k));
    },
    bell: true,
    detail: `Checked ${checkedAuto} automated messages in the last ${lookbackHours}h (trial ends ${TRIAL_END_ET}):\n${bullets.join('\n')}`,
    metadata: {
      issueCount: issues.length,
      checkedCount: checkedAuto,
      itemKeys: displayedKeys,
      trialEndEt: TRIAL_END_ET,
    },
  });

  if (!notif) {
    throw new Error('[outbound-comms-catcher] failed to persist admin notification');
  }
  logger.info(`[outbound-comms-catcher] flagged ${issues.length} issue(s) across ${checkedAuto} automated messages`);
  return { outcome: 'alerted', checked: checkedAuto, issues: issues.length };
}

async function daytimeCheckerHealthNote(conn, now) {
  const row = await conn('job_health').where({ job_name: JOB_NAME }).first('last_success_at').catch(() => null);
  const lastMs = row?.last_success_at ? toMs(row.last_success_at) : NaN;
  if (!Number.isFinite(lastMs)) return ' — warning: daytime checker has no recorded run yet';
  if (now.getTime() - lastMs > STALE_HEALTH_MS) return ' — warning: daytime checker stale (>36h since last run)';
  return '';
}

async function collectWeeklyCommsCatcherLine({ conn = defaultDb, now = new Date(), env = process.env } = {}) {
  if (!trialActive(now, env)) return '';
  const windowStartMs = now.getTime() - 7 * 24 * 60 * 60 * 1000;
  const inputs = await loadWindowInputs(conn, {
    lookbackStart: new Date(windowStartMs),
    contextStart: new Date(windowStartMs - TWO_HOURS_MS),
  });
  const issues = detectOutboundCommsIssues({ ...inputs, windowStartMs });
  const autoSmsCount = withoutQueueParents(inputs.smsRows)
    .filter((r) => r.direction === 'outbound' && !isManualHumanSms(r) && toMs(r.created_at) >= windowStartMs).length;
  const healthNote = await daytimeCheckerHealthNote(conn, now);
  return ` Outbound comms check (7d): ${autoSmsCount} auto texts and ${inputs.emailRows.length} scheduling emails checked (${issues.length} ${issues.length === 1 ? 'issue' : 'issues'})${healthNote}.`;
}

async function collectMondayWeeklyLine({ conn = defaultDb, now = new Date(), env = process.env } = {}) {
  const dow = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(now);
  if (dow !== 'Mon') return '';
  try {
    return await collectWeeklyCommsCatcherLine({ conn, now, env });
  } catch (e) {
    logger.warn(`[email-digest] outbound comms catcher weekly count failed: ${e.message}`);
    return ' Outbound comms check (7d): scan incomplete due to query error.';
  }
}

async function retireCatcherIfInactive({ conn = defaultDb, now = new Date() } = {}) {
  await closeOpenCatcherAlerts(conn, now);
  await conn('job_health').where({ job_name: JOB_NAME }).del();
}

module.exports = {
  TRIAL_END_ET,
  KEY_PREFIX,
  trialActive,
  isConfusionReply,
  isHumanAnsweredCall,
  withoutQueueParents,
  detectOutboundCommsIssues,
  runOutboundCommsCatcher,
  retireCatcherIfInactive,
  collectWeeklyCommsCatcherLine,
  collectMondayWeeklyLine,
};
