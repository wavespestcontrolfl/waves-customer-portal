// Messages > Calls: every call by the time it came in (owner 2026-12-29). A day at a time, one row per caller per day,
// dead air and spam folded away under it.
import { etDateString } from "../../../lib/timezone";
import { isDeadAirVm, isLooseSpam } from "../callClassification";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CALL_BACK_DAYS = 7;

export const newestFirst = (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at);
export const isRecent = (call, now = Date.now()) => now - Date.parse(call.created_at) < CALL_BACK_DAYS * DAY_MS;

// A call that waits on Waves, or that a link opened (`stands`), is always its own row. Any other joins the same caller's
// newer row of that day, so the caller's newest call is the one on top. Dead air and spam join a caller who also really
// called that day; the rest are `junk`.
function foldDay(calls, { stands, callerOf }) {
  const rows = [];
  const byCaller = new Map();
  const add = (call) => {
    const caller = callerOf(call);
    const row = caller && byCaller.get(caller);
    if (row && !stands(call)) { row.more.push(call); return; }
    const next = { call, more: [] };
    rows.push(next);
    if (caller) byCaller.set(caller, next);
  };
  const isJunk = (call) => !stands(call) && (isDeadAirVm(call) || isLooseSpam(call));
  const junk = calls.filter(isJunk);
  calls.filter((call) => !isJunk(call)).forEach(add);
  const loose = junk.filter((call) => !byCaller.has(callerOf(call)));
  junk.filter((call) => byCaller.has(callerOf(call))).forEach(add);
  rows.forEach((row) => row.more.sort(newestFirst));
  return { rows, junk: loose };
}

// `calls` newest first. [{ title, rows: [{ call, more }], junk }], empty days left out. `oldApart`: calls past the week
// get their own title (the Call back filter).
export function callDays(calls, { stands, callerOf, oldApart = false, now = Date.now() }) {
  const today = etDateString(new Date(now));
  const yesterday = etDateString(new Date(now - DAY_MS));
  const titleOf = (call, day) => {
    if (day === today) return "Today";
    if (day === yesterday) return "Yesterday";
    return oldApart && !isRecent(call, now) ? `Older than ${CALL_BACK_DAYS} days` : "Earlier";
  };
  const days = new Map();
  for (const call of calls) {
    const day = etDateString(new Date(call.created_at));
    const title = titleOf(call, day);
    if (!days.has(title)) days.set(title, new Map());
    const dates = days.get(title);
    dates.set(day, [...(dates.get(day) || []), call]);
  }
  return [...days].map(([title, dates]) => {
    const folded = [...dates.values()].map((day) => foldDay(day, { stands, callerOf }));
    return { title, rows: folded.flatMap((d) => d.rows), junk: folded.flatMap((d) => d.junk) };
  });
}
