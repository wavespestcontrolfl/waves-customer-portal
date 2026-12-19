'use strict';

/**
 * Parked-Push Policy Guard & Thu/Fri Scoreboard Recaps (owner ruling 2026-12-18):
 * Dark behind GATE_TECH_REWARDS_SCOREBOARD ($0 staff push/in-app only; zero Twilio SMS/customer comms),
 * max 2 scoreboard pushes/ET day (atomic advisory-locked cap), suppressed while driving or off-clock.
 */
const db = require('../models/db');
const logger = require('./logger');
const pushNotifications = require('./push-notifications');
const { techRewardsScoreboardLive } = require('../config/feature-gates');
const { getScoreboardV2 } = require('./tech-scorecard-v2-scoreboard');
const { applyAssignable } = require('./technician-eligibility');
const { etDateString, etParts } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE } = require('../utils/staff-time-work-date');

const MAX_SCOREBOARD_PUSHES_PER_DAY = 2;
const SCOREBOARD_NOTIFICATION_PREFIX = 'scoreboard_';
const SCOREBOARD_URL = '/admin/timetracking?tab=scoreboard';
const gateOn = () => techRewardsScoreboardLive() === true;

function evaluatePushEligibility({ gateEnabled, clockedIn, driving, todayPushCount }) {
  if (!gateEnabled) return { allowed: false, reason: 'gate_dark' };
  if (!clockedIn) return { allowed: false, reason: 'off_clock' };
  if (driving) return { allowed: false, reason: 'driving' };
  if (Number(todayPushCount) >= MAX_SCOREBOARD_PUSHES_PER_DAY) return { allowed: false, reason: 'daily_cap_reached' };
  return { allowed: true, reason: null };
}

function buildThursdayPaceRecap(scoreboard) {
  const pace = scoreboard?.leanV3?.weeklyPace;
  const ladder = scoreboard?.leanV3?.salesLadder;
  const score = scoreboard?.monthly?.complete ? scoreboard.monthly.score : null;
  const pacePart = pace?.configured ? (pace.aboveBar ? 'Above your 4-shift pace bar' : `${pace.pacePct ?? 0}% of your 4-shift pace bar`) : 'Route pace active';
  const ladderPart = ladder ? `${ladder.effectivePlans90d} active 90d plans (${ladder.tierLabel} ${(ladder.tierRateBps / 100).toFixed(0)}%)` : 'Sales ladder tracking';
  const scorePart = score != null ? `Monthly score ${score}/100.` : 'Monthly score building.';
  return { type: 'scoreboard_thu_recap', title: 'Thursday route pace recap', body: `${pacePart}. ${ladderPart}. ${scorePart}`, url: SCOREBOARD_URL };
}

function buildFridayPayRecap(scoreboard) {
  const check = scoreboard?.leanV3?.fridayPay?.latestCheck;
  const dollars = (cents) => `$${((Number(cents) || 0) / 100).toFixed(2)}`;
  const body = check
    ? `Latest paycheck ${dollars(check.netCents)} net (${dollars(check.commissionCents)} commission, ${dollars(check.reviewBonusCents)} reviews).`
    : `${scoreboard?.reviews?.count || 0} Google reviews this month and ${dollars(scoreboard?.commission?.yearToDateCents)} YTD commission recorded.`;
  return { type: 'scoreboard_fri_recap', title: 'Friday Paid-to-the-Cent recap', body, url: SCOREBOARD_URL };
}

async function readTechPushState(trx, technicianId, today) {
  const shift = await trx('time_entries').where({ technician_id: technicianId, entry_type: 'shift', status: 'active' }).first('id');
  const driving = await trx('scheduled_services').where({ technician_id: technicianId, scheduled_date: today, status: 'en_route' }).first('id');
  const sentCount = await trx('tech_notifications').where({ technician_id: technicianId }).where('type', 'like', `${SCOREBOARD_NOTIFICATION_PREFIX}%`)
    .whereRaw(`(created_at AT TIME ZONE '${STAFF_TIME_ZONE}')::date = ?::date`, [today]).count({ n: '*' }).first();
  return { clockedIn: Boolean(shift), driving: Boolean(driving), todayPushCount: Number(sentCount?.n) || 0 };
}

async function sendScoreboardPushIfAllowed(technicianId, notice, { dedupeKey, now = new Date(), conn = db, push = pushNotifications } = {}) {
  const enabled = gateOn();
  if (!enabled) return { sent: false, reason: 'gate_dark' };
  const today = etDateString(now);
  const key = dedupeKey || `${notice.type}:${technicianId}:${today}`;
  const claimed = await conn.transaction(async (trx) => {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtext('scoreboard_push:' || ?))", [String(technicianId).toLowerCase()]);
    const check = evaluatePushEligibility({ gateEnabled: enabled, ...(await readTechPushState(trx, technicianId, today)) });
    if (!check.allowed) return { sent: false, reason: check.reason };
    const inserted = await trx('tech_notifications').insert({
      technician_id: technicianId, type: notice.type, message: `${notice.title}: ${notice.body}`,
      payload: JSON.stringify({ title: notice.title, body: notice.body, url: notice.url || SCOREBOARD_URL }), dedupe_key: key,
    }).onConflict('dedupe_key').ignore().returning('id');
    return inserted.length ? { sent: true, reason: null, notificationId: inserted[0]?.id || inserted[0] } : { sent: false, reason: 'already_sent' };
  });
  if (!claimed.sent) return claimed;
  await push.sendToAdminUser(technicianId, { title: notice.title, body: notice.body, url: notice.url || SCOREBOARD_URL, tag: key, priority: 'low' })
    .catch((err) => logger.warn(`[scoreboard-v3-push] push failed (${err.code || err.name || 'err'})`));
  return claimed;
}

async function dispatchWeeklyRecaps(kind, { now = new Date(), conn = db } = {}) {
  if (!gateOn()) return { skipped: true, reason: 'gate_dark', sent: 0 };
  const today = etDateString(now);
  const techs = await applyAssignable(conn('technicians').where({ employment_type: 'w2', role: 'technician' })).select('id');
  let sent = 0;
  for (const tech of techs) {
    try {
      const board = await getScoreboardV2(tech.id, { now });
      const notice = kind === 'friday' ? buildFridayPayRecap(board) : buildThursdayPaceRecap(board);
      const res = await sendScoreboardPushIfAllowed(tech.id, notice, { dedupeKey: `scoreboard_recap:${kind}:${tech.id}:${today}`, now, conn });
      if (res.sent) sent += 1;
    } catch (err) { logger.warn(`[scoreboard-v3-push] ${kind} recap skipped (${err.code || err.name || 'err'})`); }
  }
  return { skipped: false, sent };
}

function weeklyRecapKindForTime(now = new Date()) {
  const { dayOfWeek, hour } = etParts(now);
  if (dayOfWeek === 4 && hour >= 16) return 'thursday';
  return dayOfWeek === 5 && hour >= 12 ? 'friday' : null;
}

async function dispatchWeeklyRecapsIfDue({ now = new Date(), conn = db } = {}) {
  if (!gateOn()) return { skipped: true, reason: 'gate_dark', sent: 0 };
  const kind = weeklyRecapKindForTime(now);
  return kind ? dispatchWeeklyRecaps(kind, { now, conn }) : { skipped: true, reason: 'outside_window', sent: 0 };
}

module.exports = {
  MAX_SCOREBOARD_PUSHES_PER_DAY, evaluatePushEligibility, buildThursdayPaceRecap, buildFridayPayRecap,
  weeklyRecapKindForTime, sendScoreboardPushIfAllowed, dispatchWeeklyRecaps, dispatchWeeklyRecapsIfDue,
};
