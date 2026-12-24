/**
 * Handled means gone (owner 2026-12-23): an alert read, cleared or finished in Waves leaves the iPhone's screen too.
 *
 * A sender names what its alert speaks for (`alertRef`: bell rows, technician cards or staff chat messages). For an
 * iPhone whose Waves Admin can take alerts down (it says so at sign-up), the send is recorded here and the push carries
 * the record's id as `alertKey`. Whether it is handled is always read from the rows themselves, by the rules the bell and
 * the Today page use, so every way of handling one counts, on any device. Two things ask:
 *   - every minute (scheduler.js), one background push per phone with the keys to take down. iOS may delay or drop it;
 *   - the open Waves Admin page, for the alerts its phone still shows (native/wavesAdminPush.js).
 * An alert sent again gets a new key, so an old key never takes down the newer banner.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');

const KEEP_DAYS = 30;
const KEYS_PER_PUSH = 50; // 36-character keys: well inside the 4 KB payload
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const SOURCE_IDS = 'ANY(p.source_ids)';
// What still waits for someone, for one record `p`. A win card Today hides for now (its technician is driving, or off
// the clock: tech-win-alerts.js filterWinCards) comes back, so it still counts as open.
const OPEN_ROWS = {
  bell: () => db('notifications').whereRaw(`notifications.id = ${SOURCE_IDS}`).whereNull('read_at').whereNull('done_at'),
  card: () => require('./tech-notice-scope').scopeRouteNotices(
    db('tech_notifications').whereRaw(`tech_notifications.id = ${SOURCE_IDS}`).whereNull('dismissed_at'), db, etDateString(new Date()),
  ),
  chat: () => db('staff_chat_messages').whereRaw(`staff_chat_messages.id = ${SOURCE_IDS}`)
    .whereRaw("CASE WHEN sender = 'technician' THEN read_at ELSE acked_at END IS NULL"),
};

// The records with nothing left open.
function whereHandled(query) {
  return query.where(function handled() {
    for (const [source, open] of Object.entries(OPEN_ROWS)) {
      this.orWhere((q) => q.where('p.source', source).whereNotExists(open().select(db.raw('1'))));
    }
  });
}

function clearsAlerts(sub) {
  if (sub?.platform !== 'ios') return false;
  try {
    const data = typeof sub.subscription_data === 'string' ? JSON.parse(sub.subscription_data) : sub.subscription_data;
    return data?.clears_alerts === true;
  } catch { return false; }
}

// What an alert speaks for, or undefined when there is no row behind it.
function alertRef(source, ids) {
  const rows = [].concat(ids).filter((id) => UUID_RE.test(String(id)));
  return rows.length ? { source, ids: rows } : undefined;
}

// The same, for a sender that knows its card by dedupe_key. Never throws: the alert goes out either way.
async function cardRefByKey(dedupeKey) {
  try {
    const card = await db('tech_notifications').where({ dedupe_key: dedupeKey }).first('id');
    return alertRef('card', card?.id || []);
  } catch { return undefined; }
}

/**
 * The key for one alert about to go to one phone, or null: the phone cannot take it down, or nothing it speaks for is
 * open now (it would vanish as it arrived). Never throws: the alert goes out either way.
 */
async function recordShownAlert(sub, ref) {
  if (!ref || !clearsAlerts(sub)) return null;
  try {
    const record = db.raw('(SELECT ?::uuid[] AS source_ids) AS p', [ref.ids]);
    if (!await db(record).whereExists(OPEN_ROWS[ref.source]().select(db.raw('1'))).first(db.raw('1 AS open'))) return null;
    const [row] = await db('push_shown_alerts').insert({ subscription_id: sub.id, source: ref.source, source_ids: ref.ids }).returning('id');
    return row.id;
  } catch (err) {
    logger.warn(`[shown-alerts] not recorded: ${err.code || err.name}`);
    return null;
  }
}

/** Of the keys a phone still shows, this staff member's that are handled. An unknown key stays on the phone. */
async function handledAlerts(technicianId, keys) {
  const asked = (Array.isArray(keys) ? keys : []).filter((key) => UUID_RE.test(String(key))).slice(0, 500);
  if (!asked.length) return [];
  const handled = await whereHandled(db('push_shown_alerts as p').join('push_subscriptions as s', 's.id', 'p.subscription_id')
    .where('s.admin_user_id', technicianId).whereIn('p.id', asked)).pluck('p.id');
  // The phone takes these down itself: no background push for them.
  if (handled.length) await db('push_shown_alerts').whereIn('id', handled).whereNull('cleared_at').update({ cleared_at: new Date() });
  return handled;
}

// One phone's push. A temporary refusal (Apple down, too many requests) gives the keys back for a later sweep, after the
// wait the provider asked for; any other refusal would only repeat, so the open page catches those.
async function takeDown(sub, keys) {
  const result = await require('./push-notifications').takeDownAlerts(sub, keys);
  if (result.sent || !result.retryable) return;
  await db('push_shown_alerts').whereIn('id', keys)
    .update({ cleared_at: null, retry_at: new Date(Date.now() + (Number(result.retryAfterMs) || 60000)) });
}

/** Every minute: tells each phone which of its alerts are handled. Once each; a push iOS drops is the page's to catch. */
async function clearHandledAlerts() {
  try {
    await db('push_shown_alerts').where('sent_at', '<', new Date(Date.now() - KEEP_DAYS * 86400000)).del();
    const handled = await whereHandled(db('push_shown_alerts as p').join('push_subscriptions as s', 's.id', 'p.subscription_id')
      .where('s.active', true).whereNull('p.cleared_at')
      .whereRaw('(p.retry_at IS NULL OR p.retry_at <= now())')).pluck('p.id');
    if (!handled.length) return;
    // Claimed first, so two app instances never both send.
    const claimed = await db('push_shown_alerts').whereIn('id', handled).whereNull('cleared_at')
      .update({ cleared_at: new Date() }).returning(['id', 'subscription_id']);
    const byPhone = new Map();
    for (const row of claimed) byPhone.set(row.subscription_id, [...(byPhone.get(row.subscription_id) || []), row.id]);
    for (const sub of await db('push_subscriptions').whereIn('id', [...byPhone.keys()])) {
      const keys = byPhone.get(sub.id);
      for (let i = 0; i < keys.length; i += KEYS_PER_PUSH) await takeDown(sub, keys.slice(i, i + KEYS_PER_PUSH));
    }
  } catch (err) {
    logger.warn(`[shown-alerts] sweep failed: ${err.code || err.name}`);
  }
}

module.exports = { alertRef, cardRefByKey, recordShownAlert, handledAlerts, clearHandledAlerts };
