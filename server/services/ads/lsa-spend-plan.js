'use strict';

/**
 * How much the Local Services ad should spend a week, and how it should bid, for the open places there are (owner 2026-12-30:
 * "do we have tiers based on this?" and "$1,000 a week max after 20 paid calls"). Advice only: it is written down each morning
 * next to the agent's plan, so the owner can judge it. Nothing here changes a budget or a bid at Google.
 *   0 to 4 open: nearly full. 5 to 15: the bookings that come in anyway should fill them (about 15 new customers in two weeks).
 *   16 to 40: a real gap. Over 40: a big gap, the only level that may go above NORMAL_WEEK: at most RAISE_STEP more a week, never
 *   above MOST_WEEK, only after CALLS_NEEDED paid calls, and only while last week's calls became customers.
 */
const CALLS_NEEDED = 20;
const MOST_WEEK = 1000;
const NORMAL_WEEK = 300;
const RAISE_STEP = 100;
const DAYS_BETWEEN_RAISES = 7;
const LEVELS = [
  { key: 'full', most: 4, week: 75 },
  { key: 'small', most: 15, week: 150 },
  { key: 'gap', most: 40, week: NORMAL_WEEK },
  { key: 'big', most: Infinity, week: NORMAL_WEEK },
];

const levelOf = (open) => LEVELS.find((level) => open <= level.most);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);

/** The day the budget at Google last went up, or null: from the agent's own record of each day and the budget now. Pure. */
function raisedOn(history, weekNow, today) {
  const known = [...history, { date: today, spend: { weekNow } }].filter((day) => day.date <= today && day.spend?.weekNow != null);
  const raises = known.filter((day, i) => i > 0 && day.spend.weekNow > known[i - 1].spend.weekNow);
  return raises.at(-1)?.date || null;
}

/** Why a big gap gets no raise today, or null. `leads` = the paid leads up to yesterday (lsa-paid-leads.js). Pure. */
function raiseWait({ leads, today, raisedAt }) {
  const calls = leads.filter((l) => l.type === 'calls');
  if (calls.length < CALLS_NEEDED) return 'calls';
  const since = (days) => calls.filter((l) => daysBetween(l.date, today) <= days);
  const week = since(7);
  if (week.some((l) => l.answered === false)) return 'missed';
  if (!week.some((l) => l.won)) return 'no_customers';
  if (raisedAt && daysBetween(raisedAt, today) < DAYS_BETWEEN_RAISES) return 'recent';
  return null;
}

/**
 * { level, open, week, bidding, wait, callsToGo }. `weekNow` = the budget Google has now, in dollars a week, or null when it is
 * not known (then there is no raise). `bidding`: 'max_per_lead' | 'maximize_leads'. Pure.
 */
function spendFor({ open, weekNow, leads, today, raisedAt = null }) {
  const level = levelOf(open);
  const callsToGo = Math.max(0, CALLS_NEEDED - leads.filter((l) => l.type === 'calls').length);
  const base = { level: level.key, open, callsToGo, week: level.week, bidding: 'max_per_lead', wait: null };
  if (level.key !== 'big') return base;
  const wait = weekNow == null ? 'budget_unknown' : raiseWait({ leads, today, raisedAt });
  // A raise that was made stays while the next one waits for its week or for a missed call; with no new customer it goes back.
  const kept = Math.min(MOST_WEEK, Math.max(NORMAL_WEEK, weekNow || 0));
  if (wait) return { ...base, wait, week: ['recent', 'missed'].includes(wait) ? kept : NORMAL_WEEK };
  return { ...base, week: Math.min(MOST_WEEK, kept + RAISE_STEP), bidding: 'maximize_leads' };
}

module.exports = { CALLS_NEEDED, MOST_WEEK, NORMAL_WEEK, LEVELS, levelOf, raisedOn, spendFor };
