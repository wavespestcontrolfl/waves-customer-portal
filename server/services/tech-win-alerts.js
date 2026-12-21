'use strict';
const db = require('../models/db');
const logger = require('./logger');
const { applyAssignable } = require('./technician-eligibility');
const { etDateString, etParts } = require('../utils/datetime-et');
const { techRewardsScoreboardLive } = require('../config/feature-gates');
const { readTechPushState, MAX_SCOREBOARD_PUSHES_PER_DAY } = require('./tech-scoreboard-v3-notifications');
const { readWinSources } = require('./tech-win-sources');
const pushService = require('./push-notifications');
const { namedDeviceRows, deviceMap, forDevice, VISIT_CARD_TYPES } = require('./tech-visit-notifications');
const { scopeRouteNotices, FEED_LIMIT } = require('./tech-notice-scope');
const staffPhones = (id, conn) => namedDeviceRows(id, conn).where('ps.role', 'technician')
  .whereRaw("ps.subscription_data::jsonb->>'session_jti' IS NOT NULL")
  .whereRaw("NOT EXISTS (SELECT 1 FROM staff_revoked_tokens WHERE jti IN (ps.subscription_data::jsonb->>'session_jti', ps.subscription_data::jsonb->>'session_sid'))");
const WIN_TYPES = new Set(['scoreboard_win', 'tech_win']);
const COPY = {
  estimate: ['Estimate accepted', 'A customer accepted your estimate. Commission eligibility is checked separately.'],
  review: ['Google review credited', 'A verified review now counts toward your review rewards.'],
  tier: ['New commission tier', 'Your qualifying plan locked in a higher commission rate.'],
  commission: ['Commission on your paycheck', 'Your finalized pay stub includes sales commission.'],
};
const keyFor = (id, event) => `tech_win:${id}:${event.kind}:${event.sourceId}`;
// A weekend or day off should defer a win, without replaying months of history.
const recent = (conn, id, now, only) => readWinSources(conn, id, new Date(now.getTime() - 96 * 3600000), now, only);
const fieldStaff = (conn) => applyAssignable(conn('technicians').where({ role: 'technician', employment_type: 'w2' }));

async function ready(conn, id, now, delivering = null, sub) {
  const { hour } = etParts(now);
  if (hour < 7 || hour >= 19) return null;
  const cutoff = new Date(now.getTime() - 10 * 60 * 1000);
  const active = () => conn('time_entries').where({ technician_id: id, status: 'active' });
  const stop = conn('scheduled_services').where({ technician_id: id })
    .where((q) => q.whereIn('status', ['en_route', 'on_site']).orWhereIn('track_state', ['en_route', 'on_property']))
    .where((q) => q.whereNull('status').orWhereNotIn('status', ['completed', 'cancelled', 'skipped', 'no_show']));
  return fieldStaff(conn).where('technicians.id', id)
    .whereExists(active().where('entry_type', 'shift')).whereNotExists(active().whereIn('entry_type', ['break', 'drive', 'job']))
    .whereNotExists(stop).modify((q) => {
      if (!delivering) return;
      if (sub && sub.platform !== 'ios') q.whereExists(pushService.staffMfaPushFilter(conn('push_subscriptions as ps')
        .join('technicians as t', 'ps.admin_user_id', 't.id')
        .where({ 'ps.id': sub.id, 'ps.admin_user_id': id, 'ps.active': true, 'ps.role': 'technician', 'ps.platform': sub.platform })
        .whereNull('ps.customer_id').whereRaw('ps.staff_token_version = t.auth_token_version')
        .whereRaw('ps.subscription_data::jsonb = ?::jsonb', [sub.subscription_data])));
      else q.select(conn.raw('(select json_agg(d) from (?) d) as devices', [staffPhones(id, conn)]));
      if (delivering.payload.pushOnly) return;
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
    .whereNotExists(conn('tech_status').where('tech_id', id).whereIn('status', ['driving', 'en_route'])
      .where('location_updated_at', '>=', cutoff))
    .whereNotExists(conn('vehicle_locations as v').whereColumn('v.bouncie_imei', 'technicians.bouncie_imei')
      .where('v.speed_mph', '>', 5).whereRaw('v.ignition IS NOT FALSE').where('v.reported_at', '>=', cutoff)
      .whereRaw('(technicians.bouncie_imei_changed_at IS NULL OR (v.updated_at > technicians.bouncie_imei_changed_at AND v.reported_at > technicians.bouncie_imei_changed_at))'))
    .leftJoin('notification_preferences as prefs', function () {
      this.on('prefs.admin_user_id', 'technicians.id').andOnVal('prefs.trigger_key', 'tech_wins');
    })
    .first('technicians.id', 'prefs.push_enabled', 'prefs.bell_enabled', 'prefs.sound_enabled');
}
const lock = (trx, id) => trx.raw("SELECT pg_advisory_xact_lock(hashtext('scoreboard_push:' || ?))", [id.toLowerCase()]);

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
    const retired = waiting.filter((r) => r !== pending).map((r) => r.id);
    if (retired.length) await trx('tech_notifications').whereIn('id', retired)
      .update({ payload: trx.raw("jsonb_set(payload, '{pushPending}', 'false'::jsonb)") });
    const rows = fresh.map((e, i) => ({
      technician_id: id, dedupe_key: keyFor(id, e), type: 'tech_win',
      message: COPY[e.kind][1], payload: JSON.stringify({ headline: COPY[e.kind][0], kind: e.kind,
        pushPending: enabled && i === 0, pushOnly }),
      dismissed_at: pushOnly ? now : null,
    }));
    const saved = rows.length ? await trx('tech_notifications').insert(rows).onConflict('dedupe_key').ignore()
      .returning(['id', 'payload', 'dedupe_key', 'dismissed_at']) : [];
    const row = pending || saved.find((r) => r.payload.pushPending);
    return row ? { ...row, silent: state.sound_enabled === false } : null;
  });
}

async function startBanner(trx, id, row, clock) {
  if ((await readTechPushState(trx, id, etDateString(clock()))).todayPushCount >= MAX_SCOREBOARD_PUSHES_PER_DAY) return false;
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
  let verified = new Map(), started = false;
  const deferred = new Error('Defer milestone');
  const beforeHandoff = async (sub) => {
    const allowed = await conn.transaction(async (trx) => {
      await lock(trx, id);
      if (!started && !(await startBanner(trx, id, row, clock))) return false;
      if (!(await recent(trx, id, clock(), row.payload.kind)).some((e) => keyFor(id, e) === row.dedupe_key)) throw deferred;
      const state = await ready(trx, id, clock(), row, sub);
      if (!canSend(state, row)) throw deferred;
      verified = deviceMap(state.devices || []);
      if ((row.payload.pushOnly || sub?.platform === 'ios') && content(id, sub) !== details) throw deferred;
      return true;
    }).catch((err) => { if (err !== deferred) throw err; return false; });
    if (allowed) started = true;
    return allowed;
  };
  const common = { tag: `tech-win-${row.id}`, priority: 'low', ephemeral: true, silent: row.silent };
  const details = { ...common, title: COPY[row.payload.kind][0],
    body: row.payload.pushOnly ? '' : 'Open Waves for details.',
    url: techRewardsScoreboardLive() ? '/admin/timetracking?tab=scoreboard' : '/admin/today' };
  const generic = { ...common, title: 'New activity', body: 'Open Waves for details.', url: '/admin/today' };
  const content = forDevice(details, () => verified, generic);
  const permittedDevices = deviceMap(await staffPhones(id, conn));
  await push.sendToAdminUser(id, content, { beforeHandoff, staffMilestone: true, permittedDevices, pushOnly: row.payload.pushOnly });
}

async function dispatchTechWins({ conn = db, push = pushService, clock = () => new Date() } = {}) {
  const ids = await fieldStaff(conn).whereIn('id', conn('time_entries')
    .where({ entry_type: 'shift', status: 'active' }).select('technician_id')).pluck('id');
  for (const id of ids) {
    try { await notify(conn, id, push, clock); }
    catch (err) { logger.warn(`[tech-wins] check failed (${err.code || err.name || 'error'})`); }
  }
}

// Hide stale and reassigned wins, source IDs and unreleased scoreboard links.
async function filterWinCards(conn, id, rows, now = new Date(), feed) {
  let events = [];
  try {
    const candidates = await recent(conn, id, now);
    if (feed && rows.length === FEED_LIMIT && candidates.length) {
      const other = rows.filter((r) => !WIN_TYPES.has(r.type));
      rows = other.concat(await feed.clone().whereIn('type', [...WIN_TYPES])
        .whereIn('dedupe_key', candidates.map((e) => keyFor(id, e))).limit(FEED_LIMIT - other.length));
    }
    const state = await ready(conn, id, now);
    if (state && state.bell_enabled !== false) events = candidates;
  } catch (err) {
    logger.warn(`[tech-wins] feed check failed (${err.code || err.name || 'error'})`);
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
