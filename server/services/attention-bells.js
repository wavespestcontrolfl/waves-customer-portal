'use strict';

/**
 * Admin bells that open and clear themselves (owner 2026-12-24: "They have to have a way to trigger that they're
 * done"). Every five minutes each kind in attention-bell-kinds.js is read again:
 *   - a record that needs a person now and has no bell rings one;
 *   - a bell whose record is settled (accepted, sent, paid, restocked, closed out ...) is marked done, with the reason;
 *   - a record that needs a person again later rings again (admin-alert-episodes.js); one a person marked Done stays done.
 * Work that was already waiting on the first run, or a burst of more than five, does not ring by name: one bell per
 * kind counts it. Those record ids are kept in system_settings. A read that fails raises and closes nothing for its kind.
 *
 * Kill switch ATTENTION_BELLS=off (feature-gates.js attentionBellsLive). Writes only notifications and its own setting.
 */

const db = require('../models/db');
const logger = require('./logger');
const episodes = require('./admin-alert-episodes');
const bellPolicy = require('./notification-bell-policy');
const { composeAdminAlert } = require('./admin-alert-compose');
const { attentionBellsLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { KINDS, WORK_THE_LIST } = require('./attention-bell-kinds');

const BACKLOG_KEY = 'attention_bells_backlog';
const MAX_NEW_BY_NAME = 5;

const idOf = (kind, key) => key.slice(kind.prefix.length);
const groupKey = (kind) => `attention-group:${kind.prefix.slice(0, -1)}`;

// A name or an address can hold text the alert rules refuse: the bell still rings, dropping the line first, then the name.
function compose(spec) {
  const plainWhy = { ...spec, why: 'Open it to see what it is about.' };
  for (const words of [spec, plainWhy]) {
    try {
      return composeAdminAlert(words);
    } catch (err) {
      if (err.code !== 'ADMIN_ALERT_RULE') throw err;
    }
  }
  return composeAdminAlert({ ...plainWhy, action: 'something needs you' });
}

/** Raise one bell on a stable key: quiet while it stands or a person marked it Done, and again after it was settled. */
function raiseBell(category, key, spec, { metadata, ...opts } = {}) {
  const alert = compose(spec);
  return episodes.raiseAdminAlertWithReopen(category, alert.headline, alert.why, {
    ...opts, bellDefault: true, dedupeKey: key, link: alert.link, metadata: { ...metadata, ...alert.metadata },
  });
}

// Owner switched the settings group off: nothing to write, and no silenced-alert record every five minutes.
const groupIsOn = async (kind) => !bellPolicy.isBellPolicyEnabled()
  || bellPolicy.bellAllowed({ category: kind.category, options: { bellDefault: true } });

async function readBacklog() {
  const row = await db('system_settings').where({ key: BACKLOG_KEY }).first('value');
  return row?.value ? JSON.parse(row.value) : {};
}

async function writeBacklog(backlog) {
  const value = JSON.stringify(backlog);
  await db('system_settings').insert({ key: BACKLOG_KEY, value, category: 'notifications' })
    .onConflict('key').merge({ value, updated_at: db.fn.now() });
}

// Why each of these records is done; a record not in the answer still needs a person.
async function settledReasons(conn, kind, ids, liveIds) {
  const gone = liveIds ? ids.filter((id) => !liveIds.has(id)) : ids;
  if (!gone.length) return new Map();
  return kind.settled ? kind.settled(conn, gone) : new Map(gone.map((id) => [id, kind.done]));
}

// Closed under the lock a raise takes, on a second read, so an alert raised meanwhile is never closed as old news.
async function closeSettled(kind, standing, liveIds) {
  const reasons = await settledReasons(db, kind, standing.map((key) => idOf(kind, key)), liveIds);
  let closed = 0;
  for (const id of reasons.keys()) {
    const key = `${kind.prefix}${id}`;
    closed += await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${key}`]);
      const reason = (await settledReasons(trx, kind, [id], liveIds)).get(id);
      return reason ? episodes.closeAdminAlertKeys(trx, [key], 'settled', { resolution: reason }) : 0;
    });
  }
  return closed;
}

// The records another open alert already names (an estimator draft's own bell, a new lead's).
async function alreadyCovered(kind, items) {
  if (!kind.coveredBy || !items.length) return new Set();
  const ref = `COALESCE(metadata->>'${kind.coveredBy}', metadata->'payload'->>'${kind.coveredBy}')`;
  const rows = await db('notifications').where({ recipient_type: 'admin' }).whereNull('done_at')
    .whereRaw(`${ref} = ANY(?::text[])`, [items.map(({ id }) => id)])
    .whereRaw("COALESCE(metadata->>'feed', '') <> 'activity'")
    .select(db.raw(`${ref} AS id`));
  return new Set(rows.map((row) => row.id));
}

// The records already counted together that still need a person, by the same rule that closes a named bell.
async function stillCounted(kind, known, liveIds) {
  if (!known?.length) return known;
  const done = await settledReasons(db, kind, known, liveIds);
  return known.filter((id) => !done.has(id));
}

// Which records are counted together instead of ringing by name: `kept` from earlier runs, plus a new burst.
function backlogFor(kind, kept, live, unrung) {
  const liveIds = live.map(({ id }) => id);
  if (kind.groupOnly) return liveIds;
  if (!kind.backlog) return [];
  if (!kept) return liveIds;
  const fresh = unrung.filter(({ id }) => !kept.includes(id));
  return fresh.length > MAX_NEW_BY_NAME ? [...kept, ...fresh.map(({ id }) => id)] : kept;
}

// The counted bell rings for a record it did not count before. A standing list a person has not closed (duplicates to
// review) only updates its count. The same records, or fewer, stay quiet, and so does one a person marked Done.
const ringOnNewWork = (kind, ids) => (row, meta) => {
  const counted = new Set(meta?.itemKeys || []);
  return ids.some((id) => !counted.has(id)) && (Boolean(row.done_at) || !kind.groupOnly);
};

// Kinds that share a daily limit count every bell they ring, a counted bell that rings again included, in one tally per
// Eastern day beside the backlog. A record left out is still waiting tomorrow, so it rings then.
const TALLY_KEY = 'rings_today';
function ringsLeftToday({ dailyLimit }, backlog) {
  if (!dailyLimit) return Infinity;
  const { day, count } = backlog[TALLY_KEY] || {};
  return Math.max(0, dailyLimit.rings - (day === etDateString() ? count : 0));
}
async function countRing({ dailyLimit }, backlog, raised) {
  if (!raised?.rang || !dailyLimit) return;
  const { day, count } = backlog[TALLY_KEY] || {};
  backlog[TALLY_KEY] = { day: etDateString(), count: (day === etDateString() ? count : 0) + 1 };
  await writeBacklog(backlog);
}

async function syncGroup(kind, ids) {
  if (!kind.group) return null;
  const key = groupKey(kind);
  if (!ids.length) {
    await episodes.closeAdminAlertKeys(db, [key], 'settled', { resolution: kind.group.done || 'All of them are done' });
    return null;
  }
  const { area, action, link, countOf = (list) => list.length } = kind.group;
  return raiseBell(kind.category, key, {
    area, action: action(countOf(ids)), why: WORK_THE_LIST, link, severity: 'needs-you', who: 'person',
    subject: { type: 'check', id: key }, doneWhen: 'list_empty',
  }, { refreshOnDedupe: true, ringOnRefresh: ringOnNewWork(kind, ids), metadata: { itemKeys: [...ids].sort() } });
}

async function refreshStanding(kind, items) {
  for (const { id, spec, metadata } of items) await raiseBell(kind.category, `${kind.prefix}${id}`, spec, { metadata, refreshOnDedupe: true, ringOnRefresh: false });
}

async function reconcileKind(kind, backlog) {
  const live = kind.load ? await kind.load() : null;
  const standing = await episodes.openAdminAlertKeys(db, kind.prefix);
  const liveIds = live && new Set(live.map(({ id }) => id));
  const result = { raised: 0, closed: await closeSettled(kind, standing, liveIds) };
  if (!live) return result;

  const rung = new Set(standing);
  if (kind.refresh) await refreshStanding(kind, live.filter(({ id }) => rung.has(`${kind.prefix}${id}`)));
  const unrung = live.filter(({ id }) => !rung.has(`${kind.prefix}${id}`));
  const grouped = backlogFor(kind, await stillCounted(kind, backlog[kind.prefix], liveIds), live, unrung);
  // Saved before anything rings: a run cut short never rings its backlog by name on the next one.
  if (kind.backlog && JSON.stringify(backlog[kind.prefix]) !== JSON.stringify(grouped)) {
    backlog[kind.prefix] = grouped;
    await writeBacklog(backlog);
  }
  if (!(await groupIsOn(kind))) return result;
  // Out of rings, a counted bell may still close; a new or bigger count waits for tomorrow.
  if (!grouped.length || ringsLeftToday(kind, backlog)) await countRing(kind, backlog, await syncGroup(kind, grouped));
  const fresh = unrung.filter(({ id }) => !grouped.includes(id));
  const covered = await alreadyCovered(kind, fresh);
  for (const { id, spec, metadata } of fresh.filter((row) => !covered.has(row.id)).slice(0, ringsLeftToday(kind, backlog))) {
    const raised = await raiseBell(kind.category, `${kind.prefix}${id}`, spec, { metadata });
    if (raised?.rang) result.raised += 1;
    await countRing(kind, backlog, raised);
  }
  return result;
}

/** Why the record behind this bell is already done, read now; null while it still needs a person or is no kind here. */
async function settledNow(dedupeKey) {
  const key = String(dedupeKey || '');
  const kind = KINDS.find(({ prefix }) => key.startsWith(prefix));
  if (!kind) return null;
  const id = idOf(kind, key);
  const live = kind.load ? new Set((await kind.load()).map((row) => row.id)) : null;
  return (await settledReasons(db, kind, [id], live)).get(id) || null;
}

/** One pass over every kind. Never throws: one kind's failure is logged and the others still run. */
async function runAttentionBells({ kinds = KINDS } = {}) {
  const totals = { raised: 0, closed: 0, failed: [] };
  if (!attentionBellsLive()) return totals;
  let backlog;
  try {
    backlog = await readBacklog();
  } catch (err) {
    logger.warn(`[attention-bells] backlog not read, nothing done: ${err.code || err.name}`);
    return { ...totals, failed: ['backlog'] };
  }
  for (const kind of kinds) {
    try {
      const { raised, closed } = await reconcileKind(kind, backlog);
      totals.raised += raised;
      totals.closed += closed;
    } catch (err) {
      totals.failed.push(kind.prefix);
      logger.warn(`[attention-bells] ${kind.prefix} failed: ${err.code || err.name}`);
    }
  }
  if (totals.raised || totals.closed) logger.info(`[attention-bells] raised ${totals.raised}, closed ${totals.closed}`);
  return totals;
}

module.exports = { runAttentionBells, raiseBell, settledNow };
