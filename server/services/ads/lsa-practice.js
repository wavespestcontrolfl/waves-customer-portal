'use strict';

/**
 * Local Services Ads practice run (owner 2026-12-21: "simulate lsa ... how it would actually work in real time").
 * Like paper trading: real new callers stand in for LSA callers, the money is pretend. Pure: no clock, no database,
 * no Google, no random source. Nothing here can change an ad.
 *
 * How the practice ad behaves, and where each part comes from:
 *  - It shows 7 AM to 7 PM ET, the live ad schedule.
 *  - Each day has its own money, the weekly budget / 7. The ad shows while some is left and goes dark for the rest of the
 *    day when the calls used it up (seen on the one real LSA day, Nov 27 2026).
 *  - Google calls the weekly budget an average and names no daily rule for this ad type. So `carry: true` plays the other
 *    way it may work: unused money is kept for later days, and an overspent day is paid back by the next days.
 *  - A month never costs more than daily budget x 30.4 (Google's rule).
 *  - A call costs money when a person answers, or when it is missed after more than 20 seconds (Google's rule).
 *  - Who calls, who is answered, who becomes a customer and what they pay: real new callers, real results.
 * What no one can know before the real ad runs: how many calls Google sends at our price limit. That is `perDay`.
 */

const { addStaffWorkDays: addDays } = require('../../utils/staff-time-work-date'); // ET date + whole days

const OPEN_HOUR = 7;
const CLOSE_HOUR = 19;
const MONTH_DAYS = 30.4;
const MAX_CARRY_DAYS = 7;
const MISSED_CHARGE_SECONDS = 20;
const PROSPECT_SHARE = 0.65; // 65 of 100 answered new callers wanted service (Sep 22 to Dec 21 2026)
const LEVEL_DAYS = 28;
const GOLDEN = 0.6180339887;

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Callers Google would charge for. Answered: only those who wanted service, not vendors, wrong numbers or spam. Missed
 * after 20 seconds: nobody knows what they wanted, so the same share of them counts, picked by a fixed number of the
 * call (`pick2`), never by chance.
 */
function standIns(callers) {
  return callers.filter((c) => c.hour >= OPEN_HOUR && c.hour < CLOSE_HOUR
    && (c.answered ? c.lead : c.seconds > MISSED_CHARGE_SECONDS && (c.lead || c.pick2 < PROSPECT_SHARE)));
}

/** Stand-ins in time order, ready to play: grouped by day, with the number of callers in the 28 days before a day. */
function prepare(callers) {
  const byDay = new Map();
  for (const c of callers) {
    if (!byDay.has(c.date)) byDay.set(c.date, []);
    byDay.get(c.date).push(c);
  }
  const levels = new Map();
  const callersBefore = (date) => {
    if (!levels.has(date)) {
      let n = 0;
      let day = date;
      for (let i = 1; i <= LEVEL_DAYS; i += 1) { day = addDays(day, -1); n += (byDay.get(day) || []).length; }
      levels.set(date, n);
    }
    return levels.get(date);
  };
  return { on: (date) => byDay.get(date) || [], callersBefore };
}

/**
 * Part of the new callers that come through the ad on `date`, so that Google sends about `perDay` calls on an average
 * day. Measured on the 28 days before `date`, so a finished day never changes when new calls come in.
 */
function shareOn(pool, date, perDay) {
  const callers = pool.callersBefore(date);
  return callers ? Math.min(1, (perDay * LEVEL_DAYS) / callers) : 1;
}

/** Same caller list, other luck: shifts the fixed number that decides which callers come through the ad. */
const comesThrough = (caller, share, luck) => ((caller.pick + luck * GOLDEN) % 1) < share;

/**
 * Plays the ad over `from`..`to` (ET dates, both included). `pool` = prepare(stand-ins). Returns { calls, days, totals }.
 * `dayBudget`: a number, or a function of the day's place in the run (0 = first day) when the limit changes on the way.
 * calls: the callers the ad would have paid for. days: one row a day; `darkAt` = { hour, minute } when the money ran
 * out, 'all day' when the day started without money, null when the ad showed until 7 PM.
 */
function playAd(pool, { from, to, dayBudget, price, perDay, carry = false, luck = 0 }) {
  const moneyOn = typeof dayBudget === 'function' ? dayBudget : () => dayBudget;
  const calls = [];
  const days = [];
  let money = 0;
  let credit = 0;
  let month = null;
  let monthSpend = 0;
  const hasMoney = () => credit > 0 && monthSpend < money * MONTH_DAYS;
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (date.slice(0, 7) !== month) { month = date.slice(0, 7); monthSpend = 0; }
    money = moneyOn(days.length);
    credit = carry ? Math.min(credit + money, money * MAX_CARRY_DAYS) : money;
    const day = { date, darkAt: hasMoney() ? null : 'all day', calls: 0, spend: 0, missed: 0, customers: 0 };
    const share = shareOn(pool, date, perDay);
    for (const c of pool.on(date)) {
      if (!hasMoney()) break;
      if (!comesThrough(c, share, luck)) continue;
      const cost = c.lawn ? price.lawn : price.pest;
      credit -= cost;
      monthSpend += cost;
      calls.push({ ...c, price: cost });
      day.calls += 1;
      day.spend = round2(day.spend + cost);
      if (!c.answered) day.missed += 1;
      if (c.won) day.customers += 1;
      if (!hasMoney()) day.darkAt = { hour: c.hour, minute: c.minute };
    }
    days.push(day);
  }
  return { calls, days, totals: totalsOf(calls) };
}

function totalsOf(calls) {
  const won = calls.filter((c) => c.won);
  const sum = (rows, key) => round2(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0));
  return {
    calls: calls.length, spend: sum(calls, 'price'), missed: calls.filter((c) => !c.answered).length,
    customers: won.length, firstSales: sum(won, 'firstSale'),
  };
}

/** The middle 8 of 10 values, and the middle one. */
function band(values) {
  const s = [...values].sort((a, b) => a - b);
  const at = (p) => s[Math.round(p * (s.length - 1))];
  return { low: at(0.1), mid: at(0.5), high: at(0.9) };
}

/**
 * What `length` days of the ad would have given: played over every stretch of that length between `from` and `to`, with
 * `lucks` different picks of callers, half of them with and half without `carry` (nobody knows which one Google does).
 * Returns the 8-in-10 range of each total, the chance to spend `target`, and the share of plays with no customer.
 */
function pastRange(pool, { from, to, length, lucks = 20, target = null, ...ad }) {
  const all = [];
  let stretches = 0;
  for (let start = from; addDays(start, length - 1) <= to; start = addDays(start, 1)) {
    stretches += 1;
    for (let luck = 1; luck <= lucks; luck += 1) {
      all.push(playAd(pool, { ...ad, from: start, to: addDays(start, length - 1), luck, carry: luck % 2 === 0 }).totals);
    }
  }
  if (!all.length) return null;
  const out = { stretches };
  for (const key of ['calls', 'spend', 'missed', 'customers', 'firstSales']) out[key] = band(all.map((t) => t[key]));
  if (target != null) out.reachesTarget = all.filter((t) => t.spend >= target).length / all.length;
  out.noCustomer = all.filter((t) => t.customers === 0).length / all.length;
  return out;
}

module.exports = {
  OPEN_HOUR, CLOSE_HOUR, PROSPECT_SHARE, LEVEL_DAYS, addDays, standIns, prepare, playAd, totalsOf, band, pastRange,
};
