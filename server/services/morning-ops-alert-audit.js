'use strict';

/**
 * "Alerts and replies" in the 5:30 AM Morning Ops email (owner 2026-12-24: an audit "like what we do for ad picker,
 * inventory, dispatch", with a morning briefing on performance). It covers yesterday, Eastern time, and shows every day:
 * who wrote or called, who got an answer from a person, and who still waits, by name.
 * Read-only, $0, no new alert and no new email. A failed read prints CHECK BROKE.
 */
const { etDateString, addETDays, parseETDateTime, formatETDayDate, formatETTime } = require('../utils/datetime-et');
const { loadReplies, scoreReplies } = require('./morning-ops-reply-audit');

const WAIT_DAYS = 7;
const MAX_NAMES = 5;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listNames = (names, max = MAX_NAMES) => {
  const all = [...new Set(names.filter(Boolean))];
  return all.length > max ? `${all.slice(0, max).join(', ')} and ${all.length - max} more` : all.join(', ');
};
const startOfDay = (day) => parseETDateTime(`${day}T00:00`).getTime();

/** Yesterday, Eastern: { start, end } in ms, plus the start of the 7 days that end with it. */
function auditWindow(nowDate) {
  const dayBack = (n) => startOfDay(etDateString(addETDays(nowDate, -n)));
  return { start: dayBack(1), end: dayBack(0), weekStart: dayBack(WAIT_DAYS) };
}

// ── Replies ──

const WAITING_WORDS = {
  text: ['texted', 'answer the text'], call: ['called', 'call back'], email: ['emailed', 'answer the email'],
  callback: ['was promised a call back', 'call back'], lead: ['asked for a quote', 'call or send the quote'], request: ['sent a request in the portal', 'answer the request'],
};

function formatWait(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? plural(hours, 'hour') : plural(Math.round(hours / 24), 'day');
}

function replyLines({ asked, answered, settled, missed, typicalWait, waiting }) {
  const wait = typicalWait == null ? '' : ` (typical wait ${formatWait(typicalWait)})`;
  const parts = [`${answered} got one from a person${wait}`, settled ? `${settled} needed no reply in the end` : '', missed.length ? `${missed.length} did not (${listNames(missed, 3)})` : ''];
  const score = asked
    ? `Yesterday ${plural(asked, 'person', 'people')} wrote or called and needed an answer: ${parts.filter(Boolean).join(', ')}.`
    : 'Nobody who wrote or called yesterday needed an answer.';
  if (!waiting.length) return [`${score} Nobody is waiting from the last 7 days.`];
  const more = waiting.length > MAX_NAMES ? `, the ${MAX_NAMES} longest first` : '';
  return [
    `${score} Still waiting from the last 7 days: ${waiting.length}${more}.`,
    ...waiting.slice(0, MAX_NAMES).map((p) => {
      const [did, next] = WAITING_WORDS[p.kind];
      return `${p.name} ${did}, waiting since ${formatETDayDate(new Date(p.since))} ${formatETTime(new Date(p.since))}. Next: ${next}.`;
    }),
  ];
}

/** The section's checks, in the shape of every other Morning Ops check. */
async function runAlertAuditChecks(conn, nowDate, runCheck) {
  const window = auditWindow(nowDate);
  return [
    await runCheck('reply_audit', 'People waiting on a reply', async () => {
      const { people } = await loadReplies(conn, { from: new Date(window.weekStart), now: nowDate });
      return { meta: { lines: replyLines(scoreReplies(people, window)) } };
    }),
  ];
}

/** The section's lines, for the email. */
function alertAuditLines(checks) {
  return checks.find((c) => c.key === 'reply_audit')?.meta?.lines || [];
}

module.exports = { runAlertAuditChecks, alertAuditLines, _private: { auditWindow, replyLines } };
