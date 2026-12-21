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
const { namedDevices, forDevice, VISIT_CARD_TYPES } = require('./tech-visit-notifications');
const { scopeRouteNotices, FEED_LIMIT } = require('./tech-notice-scope');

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

async function ready(conn, id, now, delivering = null) {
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
    .modify((q) => {
      if (!delivering || delivering.payload.pushOnly) return;
      const open = () => conn('tech_notifications').where({ technician_id: id }).whereNull('dismissed_at');
      const kept = ['tech_line_sms', 'customer_visit_photos', 'follow_through_tracking', 'tech_open_visit_nudge',
        'tech_clock_out_reminder', 'tech_auto_clock_out', 'series_handover', 'schedule_block_reminder', 'lawn_watering_tech_note'];
      // Every other category ranks above wins. Today also hides wins for an inline visit or two kept cards.
      const higher = scopeRouteNotices(open(), conn, etDateString(now)).whereNotIn('type', [...WIN_TYPES]);
      q.whereExists(open().where({ id: delivering.id, read: false }))
        .whereNotExists(higher.select('technician_id').groupBy('technician_id').havingRaw(
          'COUNT(*) >= ? OR COUNT(*) FILTER (WHERE type = ANY(?::text[])) >= 2 OR BOOL_OR(type = ANY(?::text[]))',
          [FEED_LIMIT, kept, VISIT_CARD_TYPES]));
    })
    // GPS can detect a trip before the next visit starts. Match GPS arrival freshness.
    .whereNotExists(conn('tech_status').where('tech_id', id).whereIn('status', ['driving', 'en_route'])
      .where('location_updated_at', '>=', new Date(now.getTime() - 10 * 60 * 1000)))
    .leftJoin('notification_preferences as prefs', function () {
      this.on('prefs.admin_user_id', 'technicians.id').andOnVal('prefs.trigger_key', 'tech_wins');
    })
    .first('technicians.id', 'prefs.push_enabled', 'prefs.bell_enabled', 'prefs.sound_enabled');
}

const lock = (trx, id) => trx.raw("SELECT pg_advisory_xact_lock(hashtext('scoreboard_push:' || ?))", [id.toLowerCase()]);

// Save cards once, even without a device. Only one event in a batch can
// become a banner. An interrupted preflight consumes no delivery allowance.
async function stage(conn, id, now) {
  return conn.transaction(async (trx) => {
    await lock(trx, id);
    const state = await ready(trx, id, now);
    if (!state) return null;
    const events = await recent(trx, id, now);
    if (!events.length) return null;
    const keys = events.map((e) => keyFor(id, e));
    const seen = await trx('tech_notifications').where('technician_id', id)
      .where((q) => q.whereIn('dedupe_key', keys)
        .orWhere((retry) => retry.where('type', 'tech_win').whereRaw("payload->>'pushPending' = 'true'")))
      .select('id', 'type', 'payload', 'dedupe_key', 'dismissed_at');
    const waiting = seen.filter((r) => r.type === 'tech_win' && r.payload.pushPending);
    const fresh = events.filter((e) => !seen.some((r) => r.dedupe_key === keyFor(id, e)));
    if (!waiting.length && !fresh.length) return null;
    const { todayPushCount } = await readTechPushState(trx, id, etDateString(now));
    const enabled = state.push_enabled !== false && todayPushCount < MAX_SCOREBOARD_PUSHES_PER_DAY;
    const pushOnly = state.bell_enabled === false;
    // Keep at most one compatible retry. A new batch supersedes a delayed banner.
    const pending = enabled && !fresh.length && waiting.find((r) => keys.includes(r.dedupe_key) && r.payload.pushOnly === pushOnly
      && (pushOnly || !r.dismissed_at));
    for (const r of waiting) {
      if (r !== pending) await trx('tech_notifications').where({ id: r.id })
        .update({ payload: { ...r.payload, pushPending: false } });
    }
    const rows = fresh.map((e, i) => ({
      technician_id: id, dedupe_key: keyFor(id, e), type: 'tech_win',
      message: COPY[e.kind][1], payload: JSON.stringify({ headline: COPY[e.kind][0], kind: e.kind,
        pushPending: enabled && i === 0, pushOnly }),
      dismissed_at: pushOnly ? now : null,
    }));
    const saved = rows.length ? await trx('tech_notifications').insert(rows).onConflict('dedupe_key').ignore()
      .returning(['id', 'payload', 'dedupe_key', 'dismissed_at']) : [];
    const row = pending || saved.find((r) => r.payload.pushPending);
    if (!row) return null;
    return { ...row, silent: state.sound_enabled === false };
  });
}

// Claim once at the actual provider boundary. A concurrent sweep cannot
// reserve the same event, or take a slot already used by a weekly recap.
async function startBanner(trx, id, row, clock) {
  const { todayPushCount } = await readTechPushState(trx, id, etDateString(clock()));
  if (todayPushCount >= MAX_SCOREBOARD_PUSHES_PER_DAY) return false;
  const state = await ready(trx, id, clock(), row);
  if (!canSend(state, row)) return false;
  const claim = trx('tech_notifications').where({ id: row.id, technician_id: id, type: 'tech_win' })
    .whereRaw("payload->>'pushPending' = 'true'");
  if (!row.payload.pushOnly) claim.whereNull('dismissed_at');
  return (await claim.update({ type: 'scoreboard_win', created_at: clock(),
    payload: { ...row.payload, pushPending: false } })) === 1;
}

function canSend(state, row) {
  return Boolean(state && state.push_enabled !== false && row.payload.pushOnly === (state.bell_enabled === false)
    && (state.sound_enabled !== false || row.silent));
}

async function notify(conn, id, push, clock) {
  const row = await stage(conn, id, clock());
  if (!row) return;
  let verified = new Map();
  let started = false;
  const beforeHandoff = async (sub) => {
    const allowed = await conn.transaction(async (trx) => {
      await lock(trx, id);
      const events = await recent(trx, id, clock());
      if (!events.some((e) => keyFor(id, e) === row.dedupe_key)) return false;
      verified = await namedDevices(id, trx);
      // Without an in-app card, only a verified device can explain the alert.
      if (row.payload.pushOnly && content(id, sub) !== details) return false;
      if (started) return canSend(await ready(trx, id, clock(), row), row);
      return startBanner(trx, id, row, clock);
    });
    if (allowed) started = true;
    return allowed;
  };
  const board = techRewardsScoreboardLive();
  const common = { tag: `tech-win-${row.id}`, priority: 'low', ephemeral: true, silent: row.silent };
  const details = { ...common, title: COPY[row.payload.kind][0],
    body: row.payload.pushOnly ? '' : 'Open Waves for details.',
    url: board ? '/admin/timetracking?tab=scoreboard' : '/admin/today' };
  const generic = { ...common, title: 'New activity', body: 'Open Waves for details.', url: '/admin/today' };
  const content = forDevice(details, () => verified, generic);
  const permittedDevices = row.payload.pushOnly ? await namedDevices(id, conn) : null;
  await push.sendToAdminUser(id, content, { beforeHandoff, configuredOnly: true, permittedDevices });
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
    return [{ ...safe, payload: { kind: event.kind, headline: COPY[event.kind][0], scoreboard: techRewardsScoreboardLive() } }];
  });
}

module.exports = { dispatchTechWins, filterWinCards };
