'use strict';

/**
 * The game half of the technician scoreboard (owner 2026-12-22): one weekly challenge the technician picks,
 * points that add up to a level, and perks the owner sends.
 *
 * Points are for levels only. Nothing here reads or writes payroll, and no other module may turn points into pay.
 * Progress uses the scorecard's own readers, so a challenge and the monthly score can never disagree.
 */
const db = require('../models/db');
const reviewIncentives = require('./review-incentives');
const { readArrivalOnTime } = require('./tech-scorecard-arrival');
const { readCloseoutInTwoHours } = require('./tech-scorecard-closeout');
const { ScoreboardError } = require('./tech-rewards-scoreboard');
const { etDateString } = require('../utils/datetime-et');
const { STAFF_TIME_ZONE, addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEVEL_POINTS = 1000;
const POINTS = Object.freeze({ goal: 100, stretch: 150, review: 50, plan: 100 });
const MIN_MEASURED = 5; // fewer stops than this cannot win or lose a percent challenge
const PERK_TITLE_MAX = 80;
const RECENT_PERKS = 5;
// The arrival and closeout stretches are the marks that earn full monthly points.
const CHALLENGES = Object.freeze({
  arrival: { label: 'Arrive on time', unit: 'percent', goal: 90, stretch: 95 },
  closeout: { label: 'Close visits within 2 hours', unit: 'percent', goal: 90, stretch: 97 },
  reviews: { label: 'Get Google reviews', unit: 'count', goal: 2, stretch: 3 },
});

const DATE = (column) => `to_char(${column}, 'YYYY-MM-DD')`;
const weekWindow = (weekStart) => ({ from: weekStart, to: addStaffWorkDays(weekStart, 6) });

function readReviewPayouts(conn, technicianId, { from, to }, policy) {
  const minRating = Math.max(1, Number.parseInt(policy?.minRating, 10) || 1);
  return conn('review_incentive_payouts as p')
    .leftJoin('google_reviews as gr', 'p.google_review_id', 'gr.id')
    .where({ 'p.technician_id': technicianId })
    .whereIn('p.source', reviewIncentives.PAYOUT_ELIGIBLE_SOURCES)
    .whereIn('p.status', ['earned', 'paid'])
    .where('p.amount_cents', '>', 0)
    .whereRaw(
      "(p.status = 'paid' OR p.google_review_id IS NULL OR (gr.id IS NOT NULL AND gr.missing_since IS NULL AND COALESCE(gr.star_rating, 0) >= ?))",
      [minRating],
    )
    .whereRaw(`(COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date >= ?::date`, [from])
    .whereRaw(`(COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date <= ?::date`, [to])
    .orderBy('p.earned_at', 'asc')
    .orderBy('p.id', 'asc')
    .select(
      'p.id',
      'p.source',
      'p.status',
      'p.amount_cents',
      'p.earned_at',
      conn.raw(`to_char((COALESCE(p.earned_at, p.created_at) AT TIME ZONE '${STAFF_TIME_ZONE}')::date, 'YYYY-MM-DD') AS earned_date`),
    );
}

// Points and challenges drop a review Google removed, even after its bonus was paid. The money report keeps it.
async function countReviews(conn, technicianId, window) {
  const policy = await reviewIncentives.getPolicy(conn);
  return (await readReviewPayouts(conn, technicianId, window, policy).whereNull('gr.missing_since')).length;
}

function percent(done, measured) {
  return measured >= MIN_MEASURED ? Math.floor((done * 100) / measured) : null;
}

// The technician's number so far, or null while too few stops are measured.
async function readProgress(conn, technicianId, key, window) {
  if (key === 'arrival') {
    const { onTimeStops, measuredStops } = await readArrivalOnTime(technicianId, window, {}, conn);
    return percent(Number(onTimeStops) || 0, Number(measuredStops) || 0);
  }
  if (key === 'closeout') {
    const closeout = await readCloseoutInTwoHours(technicianId, window, conn);
    // The scorecard gives full points when delivery times cannot be read; so does the challenge.
    return closeout.status === 'owner_missing' ? 100 : percent(closeout.onTime, closeout.owed);
  }
  return countReviews(conn, technicianId, window);
}

function challengePoints({ goal, stretch }, progress) {
  if (progress == null || progress < goal) return 0;
  return POINTS.goal + (progress >= stretch ? POINTS.stretch : 0);
}

function challengeRows(conn, technicianId) {
  return conn('tech_weekly_challenges').where({ technician_id: technicianId }).orderBy('week_start', 'desc')
    .select('id', 'challenge_key', 'goal', 'stretch', 'points', conn.raw(`${DATE('week_start')} AS week_start`));
}

// A finished week that has no frozen points yet is worked out live. A new pick freezes it, so at most one is open.
async function withPoints(conn, technicianId, row) {
  if (row.points != null) return row;
  const progress = await readProgress(conn, technicianId, row.challenge_key, weekWindow(row.week_start));
  return { ...row, points: challengePoints(row, progress) };
}

const publicChallenge = (row) => ({
  key: row.challenge_key, ...CHALLENGES[row.challenge_key], goal: row.goal, stretch: row.stretch,
});

async function readChallengePoints(conn, technicianId, rows) {
  const settled = [];
  for (const row of rows) settled.push(await withPoints(conn, technicianId, row));
  return settled;
}

// The option for the lowest of the matching parts that count in this month's score (a part of weight 0 is not in it).
function suggestedKey(parts) {
  const scored = parts.filter((p) => CHALLENGES[p.key] && p.weight > 0 && p.score != null).sort((a, b) => a.score - b.score);
  return scored[0]?.key || null;
}

function levelFor(points) {
  return { points, level: Math.floor(points / LEVEL_POINTS) + 1, intoLevel: points % LEVEL_POINTS, levelPoints: LEVEL_POINTS };
}

// Last week's result. A week with too few measured stops was neither won nor missed, so it shows nothing.
async function readLastWeek(conn, technicianId, row, weekStart) {
  if (row?.week_start !== addStaffWorkDays(weekStart, -7)) return null;
  if (!row.points && await readProgress(conn, technicianId, row.challenge_key, weekWindow(row.week_start)) == null) return null;
  return { label: publicChallenge(row).label, points: row.points };
}

async function readLifetimeCounts(conn, technicianId, today) {
  const reviews = await countReviews(conn, technicianId, { from: '2000-01-01', to: today });
  const plans = await conn('commission_plan_events')
    .where({ technician_id: technicianId, is_recurring: true }).whereNull('cancelled_on')
    .where('accepted_on', '<=', today).count('* as n').first();
  return { reviews, plans: Number(plans.n) || 0 };
}

async function readPerks(conn, technicianId, { forOwner }) {
  const query = conn('tech_perks').where({ technician_id: technicianId });
  if (forOwner) return query.orderBy('created_at', 'desc').limit(RECENT_PERKS).select('id', 'title', 'created_at as sentAt', 'seen_at as seenAt');
  return query.whereNull('seen_at').orderBy('created_at', 'asc').limit(1).select('id', 'title');
}

async function readGame(conn, technicianId, { today, parts = [], forOwner = false }) {
  const weekStart = staffWeekStartForWorkDate(today);
  const rows = await challengeRows(conn, technicianId);
  const current = rows.find((r) => r.week_start === weekStart) || null;
  const finished = await readChallengePoints(conn, technicianId, rows.filter((r) => r.week_start < weekStart));
  const { reviews, plans } = await readLifetimeCounts(conn, technicianId, today);
  const challengeTotal = finished.reduce((sum, r) => sum + r.points, 0);
  return {
    ...levelFor(challengeTotal + reviews * POINTS.review + plans * POINTS.plan),
    pointValues: POINTS,
    weekEnd: weekWindow(weekStart).to,
    minMeasured: MIN_MEASURED,
    challenge: current && {
      ...publicChallenge(current),
      progress: await readProgress(conn, technicianId, current.challenge_key, { from: weekStart, to: today }),
    },
    options: current ? [] : Object.keys(CHALLENGES).map((key) => ({ key, ...CHALLENGES[key] })),
    suggested: suggestedKey(parts),
    lastWeek: await readLastWeek(conn, technicianId, finished[0], weekStart),
    perks: await readPerks(conn, technicianId, { forOwner }),
  };
}

/** Save this week's pick, and freeze the points of any finished week. One pick a week; a second one answers 409. */
async function pickChallenge(technicianId, key, { now = new Date() } = {}) {
  if (typeof key !== 'string' || !Object.hasOwn(CHALLENGES, key)) throw new ScoreboardError(400, 'INVALID_CHALLENGE', 'Pick one of the three challenges.');
  const weekStart = staffWeekStartForWorkDate(etDateString(now));
  await db.transaction(async (trx) => {
    const { goal, stretch } = CHALLENGES[key];
    const saved = await trx('tech_weekly_challenges')
      .insert({ technician_id: technicianId, week_start: weekStart, challenge_key: key, goal, stretch })
      .onConflict(['technician_id', 'week_start']).ignore().returning('id');
    if (!saved.length) throw new ScoreboardError(409, 'ALREADY_PICKED', 'You already picked this week’s challenge.');
    const open = (await challengeRows(trx, technicianId)).filter((r) => r.points == null && r.week_start < weekStart);
    for (const row of await readChallengePoints(trx, technicianId, open)) {
      await trx('tech_weekly_challenges').where({ id: row.id }).whereNull('points').update({ points: row.points });
    }
  });
}

async function sendPerk(technicianId, rawTitle, { actorId = null } = {}) {
  if (!UUID_RE.test(String(technicianId))) throw new ScoreboardError(400, 'INVALID_TECHNICIAN', 'Technician id is not valid.');
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!title || title.length > PERK_TITLE_MAX) throw new ScoreboardError(400, 'INVALID_PERK', `Write the perk in ${PERK_TITLE_MAX} characters or fewer.`);
  const technician = await db('technicians').where({ id: technicianId, active: true }).first('id');
  if (!technician) throw new ScoreboardError(404, 'NOT_FOUND', 'Technician not found.');
  const [perk] = await db('tech_perks').insert({ technician_id: technicianId, title, sent_by: actorId }).returning(['id', 'title']);
  return perk;
}

// Own perks only: another technician's id matches no row and answers 404.
async function markPerkSeen(technicianId, perkId) {
  if (!UUID_RE.test(String(perkId))) throw new ScoreboardError(404, 'NOT_FOUND', 'Perk not found.');
  const updated = await db('tech_perks').where({ id: perkId, technician_id: technicianId })
    .update({ seen_at: db.raw('COALESCE(seen_at, now())') });
  if (!updated) throw new ScoreboardError(404, 'NOT_FOUND', 'Perk not found.');
}

module.exports = { CHALLENGES, POINTS, readReviewPayouts, readGame, pickChallenge, sendPerk, markPerkSeen, challengePoints, levelFor, suggestedKey };
