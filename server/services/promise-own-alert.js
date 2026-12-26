/**
 * One alert per promise made on a call (owner 2026-12-24).
 *
 * A quote promised on a call has its own alert within minutes ("Quote promised on call", which later carries the draft),
 * and a caller who rings again raises "X called back, we still owe". The one-hour list (followup-sla-watcher.js) and the
 * overdue reminder (call-commitments-watchdog.js) each wrote another row for the same promise. While the promise's own
 * alert is open they push that one again instead, at most once a day, never from 9 PM to 7 AM, and only through the third
 * day after it rang (owner rule 2026-11-26: every repeat reminder has an end). It stays open after that. Once it is closed and the promise is still owed,
 * they take it over as before.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { isNightQuiet } = require('./bell-banners');
const { hiddenFromSomeoneColumn } = require('./alert-choice-scope');

const STAMP = 'promiseReminderAt';
const LABEL = 'promise-own-alert';
const PREFIX = 'Reminder: this promise is still owed.';
const LAST_PREFIX = 'Last reminder: this promise is still owed.';
const REMIND_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const PUSH_LIVE_MS = 2 * 60 * 60 * 1000;

const parse = (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw) || {};

/** The last Eastern day an alert is pushed again, counted from its latest ring. */
function lastReminderDay(row) {
  const rung = Date.parse(row.metadata.rungAt || '') || new Date(row.created_at).getTime();
  return etDateString(new Date(rung + REMIND_DAYS * DAY_MS));
}

function openAlerts(conn, sids, ids) {
  const { excludeActivityOnlyFromBell } = require('./notification-service')._private;
  return excludeActivityOnlyFromBell(conn('notifications').where({ recipient_type: 'admin' }))
    .whereNull('done_at')
    .whereRaw("metadata->'retired' IS NULL")
    .where((q) => q
      .where((quote) => quote.where({ category: 'lead' }).whereRaw("metadata->>'callSid' = ANY(?::text[])", [sids])
        .whereRaw("(metadata->>'quote_promised' = 'true' OR metadata->>'estimator_engine' = 'true')"))
      .orWhere((chaser) => chaser.whereRaw("metadata->>'triggerKey' = 'promise_chaser'")
        .whereRaw("metadata->'payload'->>'commitmentId' = ANY(?::text[])", [ids])))
    .orderBy('created_at', 'desc')
    .select('id', 'title', 'body', 'link', 'metadata', 'created_at', hiddenFromSomeoneColumn(conn));
}

/** Map of promise id -> its own open alert row. A failed read answers an empty map: the lists cover every promise. */
async function ownAlertsFor(promises, conn = db) {
  const own = new Map();
  if (!promises.length) return own;
  try {
    const callIds = [...new Set(promises.map((p) => p.call_log_id).filter(Boolean))];
    const calls = callIds.length ? await conn('call_log').whereIn('id', callIds).select('id', 'twilio_call_sid') : [];
    const sidOf = new Map(calls.map((c) => [String(c.id), c.twilio_call_sid]));
    const rows = await openAlerts(conn, calls.map((c) => c.twilio_call_sid).filter(Boolean), promises.map((p) => String(p.id)));
    const shown = rows.filter((r) => !r.hidden_from_someone).map((r) => ({ ...r, metadata: parse(r.metadata) }));
    for (const p of promises) {
      const sid = p.kind === 'send_estimate' ? sidOf.get(String(p.call_log_id)) : null;
      const row = shown.find((r) => (sid && r.metadata.callSid === sid) || r.metadata.payload?.commitmentId === String(p.id));
      if (row) own.set(String(p.id), row);
    }
  } catch (err) {
    logger.warn(`[${LABEL}] lookup failed, the lists cover every promise: ${err.code || err.name}`);
    return new Map();
  }
  return own;
}

/** Push each alert again, once a day for three days, and mark it unread. At night it waits for 7 AM. Never throws. Returns how many it pushed. */
async function remindOwnAlerts(own, { now = new Date(), clock = () => new Date() } = {}) {
  if (isNightQuiet(now)) return 0;
  const awake = () => !isNightQuiet(clock());
  // A phone that comes online later never shows it after 9 PM.
  const expiresAt = new Date(Math.min(now.getTime() + PUSH_LIVE_MS, parseETDateTime(`${etDateString(now)}T21:00`).getTime())).toISOString();
  const { stampOnce, sendPush } = require('./lead-reminder-sweep').__private;
  let pushed = 0;
  for (const row of new Map([...own.values()].map((r) => [r.id, r])).values()) {
    const last = row.metadata[STAMP];
    const today = etDateString(now);
    const lastDay = lastReminderDay(row);
    if (today > lastDay || (last && etDateString(new Date(last)) === today)) continue;
    try {
      const patch = await stampOnce(STAMP, { row, meta: row.metadata }, () => now, awake);
      if (!patch) continue;
      pushed += 1;
      // The title says it is a reminder: "X called back" alone reads as a new call.
      void sendPush({ row: { ...row, title: `Reminder: ${row.title}` }, customerId: row.metadata.customerId || null, stamped: { ...row.metadata, ...patch }, reminderPrefix: today === lastDay ? LAST_PREFIX : PREFIX }, LABEL,
        awake, async () => true, expiresAt);
    } catch (err) {
      logger.warn(`[${LABEL}] reminder failed for notification ${row.id}: ${err.code || err.name}`);
    }
  }
  return pushed;
}

/** Reminds on each promise's own alert and returns the promises that have none, which the caller's list covers. */
async function withoutOwnAlerts(promises, { now = new Date() } = {}) {
  const own = await ownAlertsFor(promises);
  await remindOwnAlerts(own, { now });
  return promises.filter((p) => !own.has(String(p.id)));
}

module.exports = { withoutOwnAlerts, ownAlertsFor, remindOwnAlerts, STAMP };
