import { formatETDateOnly } from "../../../lib/timezone";

// The Agents charts' arithmetic. GET /admin/agents/control/usage sends one row per lane × model × ET bucket
// (day, or hour for today); every figure on the screens adds up those rows, so areas, models, lanes and days agree.

export const TODAY = { days: 0, skip: 0 };
export const WEEK = { days: 7, skip: 0 };
export const MONTH = { days: 30, skip: 0 };
const EMPTY = { calls: 0, errors: 0, tokens: 0, usd: 0, unpricedCalls: 0 };

export function total(rows) {
  const t = { ...EMPTY };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += r[k] || 0;
  return t;
}

export function groupBy(rows, key) {
  const out = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
}

const within = (rows, buckets) => {
  const keep = new Set(buckets);
  return rows.filter((r) => keep.has(r.t));
};

// The rows and buckets of a period. `month` and `today` are the two usage reads; today is the only hourly one.
export function usageIn({ month, today }, period) {
  if (period.days === 0) return today && { period, unit: "hour", buckets: today.window.buckets, rows: today.rows };
  if (!month) return null;
  const all = month.window.buckets;
  const end = all.length - period.skip;
  const buckets = all.slice(Math.max(0, end - period.days), end);
  return { period, unit: "day", buckets, rows: within(month.rows, buckets), before: beforeAfter(month, period) };
}

// Two equal stretches of whole days to compare, both ending before today: today is not over, so counting it would
// read as a drop. Null when 30 days of records cannot hold both.
function beforeAfter({ window: { buckets }, rows }, { days, skip }) {
  const end = buckets.length - 1;
  if (skip || days < 2 || end - 2 * days < 0) return null;
  return { now: within(rows, buckets.slice(end - days, end)), prior: within(rows, buckets.slice(end - 2 * days, end - days)) };
}

export function points(usage, rows) {
  const byBucket = groupBy(rows, (r) => r.t);
  return usage.buckets.map((t) => ({ t, ...total(byBucket.get(t) || []) }));
}

export function bucketLabel(t, unit, short) {
  if (unit === "hour") {
    const h = Number(t.slice(-2));
    return `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
  }
  return formatETDateOnly(t, short ? { weekday: "short" } : { month: "short", day: "numeric" });
}

export function periodText({ days, skip }) {
  if (days === 0) return "today";
  return skip ? "yesterday" : `in ${days} days`;
}

// "up 12% on the 7 days before", said only when both stretches have enough calls and it moved 5% or more.
export function changeText(usage, measure, pick = () => true) {
  if (!usage.before) return "";
  const now = total(usage.before.now.filter(pick));
  const prior = total(usage.before.prior.filter(pick));
  if (now.calls < 20 || prior.calls < 20 || !prior[measure]) return "";
  const moved = Math.round((now[measure] / prior[measure] - 1) * 100);
  return Math.abs(moved) < 5 ? "" : `, ${moved > 0 ? "up" : "down"} ${Math.abs(moved)}% on the ${usage.period.days} days before`;
}

const nf = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
export const count = (v) => nf.format(Math.round(v));
export const tokens = (v) => compact.format(v);
const brief = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 2 });
export const dollars = (v) => (v >= 100 ? `$${count(v)}` : `$${v.toFixed(2)}`);
// Over a column there is room for a few characters only.
const shortCount = (v) => (v < 1000 ? count(v) : brief.format(v));
const shortDollars = (v) => (v >= 1 ? `$${shortCount(v)}` : v > 0 ? `${Math.max(1, Math.round(v * 100))}¢` : "$0");
export const perCall = (v) => (v >= 1 ? dollars(v) : `${(v * 100).toFixed(v >= 0.01 ? 1 : 2)}¢`);
export const percent = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);

export const MEASURES = {
  tokens: { label: "Tokens", format: tokens, short: shortCount, phrase: "tokens" },
  usd: { label: "Cost", format: dollars, short: shortDollars, phrase: "spent" },
  calls: { label: "Calls", format: count, short: shortCount, phrase: "calls" },
};
