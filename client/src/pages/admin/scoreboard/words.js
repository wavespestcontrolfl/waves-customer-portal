// What a technician's scoreboard says to them.
import { etDateString, formatETDate, formatETTime, isETToday } from '../../../lib/timezone';

// "Good morning, Matt" in Eastern time; no name on file gives the greeting alone (owner 2026-12-21).
export function scoreboardGreeting(name, now = new Date()) {
  const hour = Number(now.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }));
  const first = String(name || '').trim().split(/\s+/)[0];
  const words = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return first && !first.includes('@') ? `${words}, ${first}` : words;
}

const TIMER_COPY = {
  job: ['a job timer has been open', 'End it when the job is done.'],
  drive: ['a drive timer has been open', 'It clears when the drive ends.'],
  break: ['a break has been open', 'End it when your break is over.'],
};
const PAUSE_COPY = {
  stop: 'Scoreboard paused: one of your stops is marked en route or on site. Check back when it is closed.',
  driving: 'Scoreboard paused: your status shows you driving. Check back when parked.',
  truck: 'Scoreboard paused: your truck was moving in the last 10 minutes. Check back when parked.',
};

// An older server sends no reason, so the general line stays as the fallback.
export function pauseLine(reason) {
  const timer = TIMER_COPY[reason?.kind];
  if (!timer) return PAUSE_COPY[reason?.kind] || 'Scoreboard paused. Check back when parked and between visits or after your shift.';
  const since = new Date(reason.since);
  const day = isETToday(etDateString(since)) ? '' : `${formatETDate(since, { month: 'short', day: 'numeric' })}, `;
  return `Scoreboard paused: ${timer[0]} since ${day}${formatETTime(since)}. ${timer[1]}`;
}

// A card in the two columns of a wide screen.
export const CARD = 'mb-5 break-inside-avoid';
export const TASK_WORDS = { done: 'Done', missed: 'Missed', open: 'Not yet', excused: 'Excused', not_asked: 'Not counted' };
export const TIERS = { gold: 'Gold', silver: 'Silver' };
// One decimal, cut and not rounded: 89.96 is Silver, so it must not read as 90.
export const scoreText = (score) => String(Math.floor(Math.round(score * 100) / 10) / 10);

function towardsNextTier(score) {
  const [name, goal] = score >= 80 ? ['Gold', 90] : ['Silver', 80];
  const gap = Number((goal - score).toFixed(2));
  return `${gap} ${gap === 1 ? 'point' : 'points'} to ${name}`;
}

// What stands by the month's score. An open month can still change, so its tier is "so far".
export function scoreNote({ status, complete, score, uncappedScore, tier, safetyCapped }) {
  if (status === 'pre_hire') return 'Before your hire date';
  if (!complete) return 'Waiting for measured work';
  if (safetyCapped) return `Safety cap active: held at ${score} (uncapped ${uncappedScore})`;
  if (status === 'closed') return TIERS[tier];
  if (score >= 90) return 'Gold so far';
  return score >= 80 ? `Silver so far, ${towardsNextTier(score)}` : towardsNextTier(score);
}

// A part of the score that counts in full, or not at all, before it is measured.
export const fullPoints = ({ status }) => ({ owner_missing: 'Full points for now', low_volume: 'Too little work to score' }[status]);
