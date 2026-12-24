import { MONTH, TODAY, WEEK } from "./usage";

// The one Agents search box. It takes the measure ("tokens", "cost"), the period ("30 days", "today") and a lane's
// state ("no backup") out of what was typed; every other word is matched as text. It replaces the filter and period
// buttons (docs/design/decisions/2026-12-24-search-replaces-filters.md).

const STATES = [
  ["nobackup", /\b(no|without a?) ?backups?\b/],
  ["unchecked", /\bunchecked\b/],
  ["locked", /\blocked\b/],
  ["idle", /\bidle\b/],
  ["changing", /\bchanging\b/],
  ["attention", /\b(failing|failed|broken|errors?|needs attention)\b/],
];
const MEASURE_WORDS = [["tokens", /\b(tokens?|usage)\b/], ["usd", /\b(costs?|spend|spending|spent)\b/], ["calls", /\bcalls used\b|\bnumber of calls\b/]];
const PERIODS = [
  [/\b(?:last |past )?(\d+) ?d(?:a(?:ys?)?)?\b/, (m) => daysPeriod(Number(m[1]))],
  [/\btoday\b/, () => TODAY],
  [/\byesterday\b/, () => ({ days: 1, skip: 1 })],
  [/\b(?:this |last |past )?week\b/, () => WEEK],
  [/\b(?:this |last |past )?month\b/, () => MONTH],
];

// The records go back 30 days.
const daysPeriod = (n) => (n <= 1 ? TODAY : { days: Math.min(30, n), skip: 0 });

// Takes phrases out of what was typed, one at a time; rest() is what no one took.
export function taker(text) {
  let rest = ` ${text.toLowerCase()} `;
  const take = (re) => {
    const found = rest.match(re);
    if (found) rest = rest.replace(re, " ");
    return found;
  };
  return { take, rest: () => rest };
}

export function takePeriod(take) {
  for (const [re, toPeriod] of PERIODS) {
    const found = take(re);
    if (found) return toPeriod(found);
  }
  return null;
}

export function readSearch(text) {
  const { take, rest } = taker(text);
  const period = takePeriod(take);
  const states = STATES.filter(([, re]) => take(re)).map(([key]) => key);
  const measure = MEASURE_WORDS.find(([, re]) => take(re))?.[0] || null;
  const words = rest().replace(/\b(at|for|in|on|by|the|over|of)\b/g, " ").trim().replace(/\s+/g, " ");
  return { period, states, measure, words };
}
