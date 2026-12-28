const crypto = require('crypto');
const nodeCron = require('node-cron');
const { AsyncLocalStorage } = require('async_hooks');
const logger = require('../services/logger');

// node-cron with every tick marked as SCHEDULED work. The same service
// entry points (SocialContentStudio.runAutonomous, Data Manager uploads,
// the manual auto-dispatch / price-scan / engagement-sync routes) are
// invoked both by cron and by HTTP handlers, and only the cron side may
// wait for a cron-lock holder slot (see cron-lock.js): an HTTP request
// parked behind the top-of-hour herd would mutate after the client gave
// up. Registering through this module — instead of node-cron directly —
// is what makes runExclusive's default correct without threading a
// request-vs-scheduled flag through every shared entry point.
const tickContext = new AsyncLocalStorage();

// node-cron 3 checks each task once a second, and with
// recoverMissedExecutions off (its default) it fires a tick only when that
// check lands inside the matching second. When the top-of-hour herd blocks
// the event loop past it, the check lands a second late and the tick is
// dropped with no log and no job_health row. On 2026-10-18 the 4:00 AM ET
// geo-grid scan and newsletter ingestion both vanished that way while the
// health cleanup at the same minute ran. Recovery fires the matching second
// late instead; node-cron still fires each occurrence at most once, and
// only seconds missed since the task's previous check (never across a
// restart) are replayed.
//
// A replay has no age limit of its own, and many bodies read their period
// from the wall clock when they run (the 23:50 month-end MRR snapshot,
// billing-day cohorts), while runExclusive measures its deadline from the
// late arrival. So a tick more than REPLAY_MAX_LATE_MS late, or one that
// crossed its calendar day in the task's own timezone, is skipped with a
// warning instead of run against the wrong period.
const REPLAY_MAX_LATE_MS = 60 * 1000;

// node-cron passes the matched time as the wall clock of the task's
// timezone, re-read as a server-local Date (TimeMatcher.apply). Read "now"
// through the same formatter so the two compare in one frame.
function wallClock(timezone) {
  if (!timezone) return () => new Date();
  const dtf = new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', fractionalSecondDigits: 3, timeZone: timezone,
  });
  return () => new Date(dtf.format(new Date()));
}

function staleReplay(matchedAt, now) {
  if (!(matchedAt instanceof Date) || Number.isNaN(matchedAt.getTime())) return null; // manual / init run
  // Both times are offset-free wall clocks, so a stall across a DST change
  // shifts the gap by an hour either way (01:50 EDT handled at 01:05 EST
  // reads -45 min). Any gap past the limit, either sign, is skipped: a tick
  // near a DST change may be dropped, never run late.
  const gapMs = now - matchedAt;
  if (Math.abs(gapMs) > REPLAY_MAX_LATE_MS) return `wall-clock gap ${Math.round(gapMs / 1000)}s`;
  if (now.toDateString() !== matchedAt.toDateString()) return 'crossed its calendar day';
  return null;
}

// node-cron 3.0.3 with recovery on fires most ticks TWICE (seen in
// production from 2026-10-21: every cron logged at :00 and again at :01).
// After a tick it stores the matched time with the milliseconds cut to 0;
// the next check, a second later, replays the previous second, whose
// matched time (milliseconds kept) is now later than the stored one, so the
// same occurrence matches again. Each task therefore remembers the matched
// second it last ran and skips a repeat of it. A manual run (no Date) is
// never skipped.
function matchedSecond(matchedAt) {
  if (!(matchedAt instanceof Date) || Number.isNaN(matchedAt.getTime())) return null;
  return Math.floor(matchedAt.getTime() / 1000);
}

// A deploy starts the new server, then sends SIGTERM to this one. From then on
// this process starts no scheduled run (the new server's own timers have them)
// and shutdown waits for the runs already going. A run that was waiting for a
// cron-lock slot counts as going: its tick may have fired before the new
// server was up, so dropping it could lose a once-a-day job.
let stopping = false;
const inFlight = new Set();

function startWork(run) {
  if (stopping) {
    logger.info('[scheduled-cron] server is stopping, run left to the new server');
    return undefined;
  }
  const result = run();
  if (typeof result?.finally !== 'function') return result;
  // Hand back the derived promise, so a rejection still reaches the caller.
  const tracked = result.finally(() => inFlight.delete(tracked));
  inFlight.add(tracked);
  return tracked;
}

function stopScheduledWork() {
  stopping = true;
  return inFlight.size;
}

// Resolves to how many runs were still going after maxMs (0 = all finished).
async function waitForScheduledWork(maxMs) {
  let timer;
  const timeUp = new Promise((resolve) => { timer = setTimeout(resolve, maxMs); });
  await Promise.race([Promise.allSettled([...inFlight]), timeUp]);
  clearTimeout(timer);
  return inFlight.size;
}

const ET_TIMEZONE = 'America/New_York';

// About 70 jobs run every 2, 5, 10 or 15 minutes, and all of them started on second 0 of the same minute. On 2026-12-28 at
// 3:30 PM ET 50 of them queued for a lock at once and the first log lines came 8 seconds late: the web server was busy
// starting jobs instead of answering screens. Each such job now starts on its own second (1 to 55) of the SAME minute, so
// no job changes its minute, hour or day. The second comes from the job's own code: every instance picks the same one, and
// it stays put when other jobs are added. An expression that names a minute, an hour or a day keeps its time exactly, and
// so does '* * * * *' (messages scheduled for a minute go out at its start).
const REPEATING = /^(?:0 )?(\*\/\d+ \* \* \* \*)$/;
const LAST_SPREAD_SECOND = 55;
function spreadStart(expression, task) {
  const minutes = REPEATING.exec(expression)?.[1];
  if (!minutes) return expression;
  const hash = crypto.createHash('sha256').update(String(task)).digest().readUInt32BE(0);
  return `${1 + (hash % LAST_SPREAD_SECOND)} ${minutes}`;
}

function schedule(expression, task, options) {
  if (options && options.timezone !== undefined && options.timezone !== ET_TIMEZONE) {
    throw new Error(`scheduled-cron: timezone must be '${ET_TIMEZONE}' (got ${JSON.stringify(options.timezone)})`);
  }
  const opts = { recoverMissedExecutions: true, ...options, timezone: ET_TIMEZONE };
  const nowInZone = wallClock(opts.timezone);
  let lastSecond = null;
  return nodeCron.schedule(
    spreadStart(expression, task),
    (...args) => {
      const second = matchedSecond(args[0]);
      if (second !== null && second === lastSecond) return undefined; // node-cron repeat of a tick that ran
      const stale = staleReplay(args[0], nowInZone());
      if (stale) {
        logger.warn(`[scheduled-cron] '${expression}' tick skipped: ${stale} (event loop blocked)`);
        return undefined;
      }
      if (second !== null) lastSecond = second;
      return startWork(() => runAsScheduledTick(() => task(...args)));
    },
    opts,
  );
}

function isScheduledTick() {
  return !!tickContext.getStore();
}

// The same marking for sweeps driven by plain timers (index.js boot
// sweeps: pdf queue, hold sweeps, wizard recovery, WDO attention…) — they
// are scheduled work too, and must wait for a holder slot like a cron
// tick rather than fail fast and silently lose the sweep.
function runAsScheduledTick(task) {
  return tickContext.run({ scheduled: true }, task);
}
function scheduleTimeout(task, ms) {
  return setTimeout(() => startWork(() => runAsScheduledTick(task)), ms);
}
function scheduleInterval(task, ms) {
  return setInterval(() => startWork(() => runAsScheduledTick(task)), ms);
}

module.exports = { ...nodeCron, schedule, REPLAY_MAX_LATE_MS, isScheduledTick, runAsScheduledTick, scheduleTimeout, scheduleInterval, startWork, stopScheduledWork, waitForScheduledWork };
