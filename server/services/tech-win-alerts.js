'use strict';

// Personal milestones share the recap budget, but Today works before the full
// scoreboard is released. Only the notification table is ever written here.
const db = require('../models/db');
const logger = require('./logger');
const { applyAssignable } = require('./technician-eligibility');
const { etDateString, etParts } = require('../utils/datetime-et');
const { techRewardsScoreboardLive } = require('../config/feature-gates');
const { readTechPushState, MAX_SCOREBOARD_PUSHES_PER_DAY } = require('./tech-scoreboard-v3-notifications');
const { readWinSources } = require('./tech-win-sources');
const pushService = require('./push-notifications');

const WIN_TYPES = new Set(['scoreboard_win', 'tech_win']);
const COPY = {
  estimate: ['Estimate accepted', 'A customer accepted your estimate. Commission eligibility is checked separately.'],
  review: ['Google review credited', 'A verified review now counts toward your review rewards.'],
  tier: ['New commission tier', 'Your qualifying plan locked in a higher commission rate.'],
  commission: ['Commission on your paycheck', 'Your finalized pay stub includes sales commission.'],
};
const keyFor = (id, event) => `tech_win:${id}:${event.kind}:${event.sourceId}`;

// A weekend or day off should defer a win, without replaying months of history.
const recent = (conn, id, now) => readWinSources(conn, id, new Date(now.getTime() - 96 * 3600000), now);
const fieldStaff = (conn) => applyAssignable(conn('technicians').where({ role: 'technician', employment_type: 'w2' }));

async function ready(conn, id, now) {
  const { hour } = etParts(now);
  if (hour < 7 || hour >= 19) return null;
  // Keep the final safety and preference checks in one database snapshot.
  const active = () => conn('time_entries').where({ technician_id: id, status: 'active' });
  const stop = conn('scheduled_services').where({ technician_id: id })
    .where((q) => q.whereIn('status', ['en_route', 'on_site']).orWhereIn('track_state', ['en_route', 'on_property']))
    .where((q) => q.whereNull('status').orWhereNotIn('status', ['completed', 'cancelled', 'skipped', 'no_show']));
  return fieldStaff(conn).where('technicians.id', id)
    .whereExists(active().where('entry_type', 'shift'))
    .whereNotExists(active().whereIn('entry_type', ['break', 'drive', 'job']))
    .whereNotExists(stop)
    .leftJoin('notification_preferences as prefs', function () {
      this.on('prefs.admin_user_id', 'technicians.id').andOnVal('prefs.trigger_key', 'tech_wins');
    })
    .first('technicians.id', 'prefs.push_enabled', 'prefs.bell_enabled', 'prefs.sound_enabled');
}

async function claim(conn, id, now) {
  return conn.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('scoreboard_push:' || ?))", [id.toLowerCase()]);
    const state = await ready(trx, id, now);
    if (!state) return null;
    const events = await recent(trx, id, now);
    if (!events.length) return null;
    const seen = await trx('tech_notifications').whereIn('dedupe_key', events.map((e) => keyFor(id, e))).pluck('dedupe_key');
    const fresh = events.filter((e) => !seen.includes(keyFor(id, e)));
    if (!fresh.length) return null;
    const { todayPushCount } = await readTechPushState(trx, id, etDateString(now));
    const banner = state.push_enabled !== false && todayPushCount < MAX_SCOREBOARD_PUSHES_PER_DAY;
    // One banner per batch, even for multiple credits. Muted events still get
    // a durable key so turning alerts on tomorrow cannot replay them.
    const rows = fresh.map((e, i) => ({
      technician_id: id, dedupe_key: keyFor(id, e), type: banner && i === 0 ? 'scoreboard_win' : 'tech_win',
      message: COPY[e.kind][1], payload: JSON.stringify({ headline: COPY[e.kind][0], kind: e.kind }),
      dismissed_at: state.bell_enabled === false ? now : null,
    }));
    const saved = await trx('tech_notifications').insert(rows).onConflict('dedupe_key').ignore().returning(['id', 'type', 'dedupe_key']);
    return saved.find((r) => r.type === 'scoreboard_win');
  });
}

async function notify(conn, id, push, clock) {
  const row = await claim(conn, id, clock());
  if (!row) return;
  // Recheck at the provider boundary, including for each additional device.
  const valid = async () => {
    const match = (await recent(conn, id, clock())).find((e) => keyFor(id, e) === row.dedupe_key);
    if (!match) return null;
    const state = await ready(conn, id, clock());
    if (!state || state.push_enabled === false) return null;
    return { ...state, kind: match.kind };
  };
  const current = await valid();
  if (!current) return;
  const board = techRewardsScoreboardLive();
  await push.sendToAdminUser(id, {
    title: COPY[current.kind][0], body: board ? 'Open your scoreboard for details.' : COPY[current.kind][1],
    tag: `tech-win-${row.id}`, url: board ? '/admin/timetracking?tab=scoreboard' : '/admin/today',
    priority: 'low', ephemeral: true, silent: current.sound_enabled === false,
  }, { beforeHandoff: async () => {
    const live = await valid();
    return Boolean(live && (live.sound_enabled !== false || current.sound_enabled === false));
  } });
}

async function dispatchTechWins({ conn = db, push = pushService, clock = () => new Date() } = {}) {
  const ids = await fieldStaff(conn).whereIn('id', conn('time_entries')
    .where({ entry_type: 'shift', status: 'active' }).select('technician_id')).pluck('id');
  for (const id of ids) {
    try { await notify(conn, id, push, clock); }
    catch (err) { logger.warn(`[tech-wins] check failed (${err.code || err.name || 'error'})`); }
  }
}

// Remove stale, reversed or reassigned wins before the feed reaches the device.
// The source IDs remain server-side. Never expose a hidden scoreboard link.
async function filterWinCards(conn, id, rows, now = new Date()) {
  let events;
  try {
    const candidates = await recent(conn, id, now);
    const state = await ready(conn, id, now);
    events = state && state.bell_enabled !== false ? candidates : [];
  } catch (err) {
    // Keep serving safety alerts, route changes and texts on a failed lookup.
    logger.warn(`[tech-wins] feed check failed (${err.code || err.name || 'error'})`);
    return rows.filter((row) => !WIN_TYPES.has(row.type));
  }
  const byKey = new Map(events.map((e) => [keyFor(id, e), e]));
  return rows.flatMap((row) => {
    if (!WIN_TYPES.has(row.type)) return [row];
    const event = byKey.get(row.dedupe_key);
    if (!event) return [];
    const { dedupe_key: _key, ...safe } = row;
    return [{ ...safe, payload: { ...row.payload, scoreboard: techRewardsScoreboardLive() } }];
  });
}

module.exports = { dispatchTechWins, filterWinCards };
