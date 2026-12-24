// admin-ui-standard: v1
// The Overview's four slider cards (owner 2026-12-24): revenue, services, recurring revenue and cash, built from the dashboard's
// feeds. Pure: no React, no fetches. A card is { id, title, slides }; SliderCard.jsx and RoundedColumns.jsx draw them.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { AGING_LABELS } from "../../../lib/aging-buckets";
import { formatETDateOnly } from "../../../lib/timezone";
import { money, signedMoney } from "./key-numbers";
import { MISSING_SUB } from "./owner-scorecard";

const day = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
const monthName = (date) => formatETDateOnly(date, { month: "long", year: "numeric" });
export const compact = (n) => (n < 0 ? `−${fmtMoneyCompact(-n)}` : fmtMoneyCompact(n)).replace(".0k", "k");
export const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const solid = (to, color = CHART_BAR) => [{ from: 0, to, color }];

export function blank(name, feed, error) {
  let state = feed == null ? "loading" : "none";
  if (error) state = "unavailable";
  return { name, value: "—", sub: MISSING_SUB[state], state };
}
export const monthColumn = (month, last) => ({ key: month, name: last ? `${monthName(month)} so far` : monthName(month), label: formatETDateOnly(month, { month: "narrow" }) });

function against(now, before) {
  const gap = Math.round(now - before);
  if (gap === 0) return "level with the same days last month";
  return `${money(Math.abs(gap))} ${gap > 0 ? "ahead of" : "behind"} the same days last month`;
}

// This month in weeks of its dates, each beside the same dates last month.
function revenueMonth({ compare }, errors) {
  const [now, before] = [compare?.period, compare?.against];
  if (!now?.series?.length || !before?.totals) return blank("Month", compare, errors.compare);
  const columns = [];
  for (let i = 0; i < now.series.length; i += 7) {
    const [part, past] = [now.series, before.series].map((series) => series.slice(i, i + 7));
    const [value, prior] = [part, past].map((days) => sum(days, (d) => Number(d.total) || 0));
    const end = i + part.length;
    columns.push({
      key: `d${i}`, name: part.length > 1 ? `${day(part[0].date)} to ${end}` : day(part[0].date), label: part.length > 1 ? `${i + 1}–${end}` : `${end}`,
      value: money(value), sub: `${money(prior)} last month`, text: compact(value),
      bars: [{ from: 0, to: prior, color: CHART_BAR_SOFT, lane: 0 }, { from: 0, to: value, color: CHART_BAR, lane: 1 }],
    });
  }
  return {
    name: "Month", value: money(now.totals.revenue), sub: against(now.totals.revenue, before.totals.revenue), chart: "Revenue this month by week, beside last month",
    columns, legend: [["This month", CHART_BAR], ["Last month", CHART_BAR_SOFT]],
  };
}

function revenueYear({ revenueByMonth: feed }, errors) {
  const first = feed?.months.findIndex((m) => m.total > 0) ?? -1;
  if (first < 0) return blank("Year", feed, errors.revenueByMonth);
  const months = feed.months.slice(first);
  const best = months.reduce((a, b) => (b.total > a.total ? b : a));
  return {
    name: "Year", value: money(sum(months, (m) => m.total)), sub: `in the last ${months.length} months. Best month: ${monthName(best.month)}`, chart: "Revenue by month",
    columns: months.map((m, i) => {
      const last = i === months.length - 1;
      return { ...monthColumn(m.month, last), value: money(m.total), sub: "collected", text: compact(m.total), bars: solid(m.total, last ? CHART_BAR : CHART_BAR_SOFT) };
    }),
    legend: [["This month so far", CHART_BAR]],
  };
}

// Work done in each service, from completed visits. The Revenue card is money collected, so the two differ.
const inOrder = (services) => Object.entries(services).filter(([, amount]) => amount > 0).sort((a, b) => b[1] - a[1]);
const totalOf = (services) => sum(Object.values(services), Number);
const serviceName = (service) => (service === "One-Time" ? "One-time" : service);
const share = (part, whole) => `${Math.round((part / whole) * 100)}%`;

function serviceRows(name, services, when, chart, note) {
  const ranked = inOrder(services);
  if (!ranked.length) return { name, value: money(0), sub: `of completed work ${when}`, note };
  const total = sum(ranked, ([, amount]) => amount);
  return {
    name, chart, note, value: money(total), sub: `of completed work ${when}. ${serviceName(ranked[0][0])} is ${share(ranked[0][1], total)}`,
    rows: ranked.map(([service, amount], i) => ({ key: service, label: serviceName(service), amount, value: money(amount), color: i === 0 ? CHART_BAR : CHART_BAR_SOFT })),
  };
}

function serviceMonths(months, top) {
  const now = months[months.length - 1];
  return {
    name: "Trend", value: money(now.services[top] || 0), sub: `of ${serviceName(top)} work so far this month`, chart: `${serviceName(top)} and all other work by month`,
    legend: [[serviceName(top), CHART_BAR], ["Other services", CHART_BAR_SOFT]],
    columns: months.map((m) => {
      const [first, total] = [m.services[top] || 0, totalOf(m.services)];
      const parts = inOrder(m.services).slice(0, 3).map(([service, amount]) => `${serviceName(service)} ${compact(amount)}`);
      return {
        ...monthColumn(m.month, m === now), value: money(total), sub: parts.join(", ") || "no completed work", text: compact(total),
        bars: [{ from: 0, to: first, color: CHART_BAR }, { from: first, to: total, color: CHART_BAR_SOFT }],
      };
    }),
  };
}

function serviceSlides({ revenueByService: feed }, errors) {
  const first = feed?.months.findIndex((m) => totalOf(m.services) > 0) ?? -1;
  const now = feed?.months.at(-1);
  const missing = now?.unpriced > 0 && `${now.unpriced} ${now.unpriced === 1 ? "visit has" : "visits have"} no price yet`;
  if (first < 0) return [{ ...blank("Month", feed, errors.revenueByService), note: missing }];
  const months = feed.months.slice(first);
  const year = {};
  for (const { services } of months) for (const [service, amount] of Object.entries(services)) year[service] = (year[service] || 0) + amount;
  return [
    serviceRows("Month", now.services, "this month", "Completed work this month by service", missing),
    serviceMonths(months, inOrder(year)[0][0]),
    serviceRows("Year", year, `in the last ${months.length} months`, "Completed work in the last 12 months by service"),
  ];
}

const moved = (m) => `${m.added.count} added, ${m.lost.count} lost`;

// Today's total less this month's change is where the month opened, so the steps always meet.
function planSteps(now) {
  const opened = now.monthly - now.net;
  const peak = opened + now.added.monthly;
  const range = Math.max(peak - Math.min(opened, now.monthly), 1);
  const floor = Math.max(0, Math.floor((Math.min(opened, now.monthly) - range) / 100) * 100);
  const step = (key, value, sub, from, to, color, text = money(value)) => ({ key, name: key, label: key, value: money(value), sub, text, bars: [{ from, to, color }] });
  return {
    floor,
    columns: [
      step("Start", opened, "a month", floor, opened, CHART_BAR),
      step("Added", now.added.monthly, `a month from ${now.added.count} added`, opened, peak, CHART_BAR_SOFT, signedMoney(now.added.monthly)),
      step("Lost", now.lost.monthly, `a month from ${now.lost.count} lost`, peak, now.monthly, CHART_ALERT, money(-now.lost.monthly)),
      step("Now", now.monthly, "a month", floor, now.monthly, CHART_BAR),
    ],
  };
}

function recurringSlides({ recurringPlansBridge: bridge }, errors) {
  const months = bridge?.months;
  if (!months?.length) return [blank("Month", bridge, errors.recurringPlansBridge)];
  const now = months[months.length - 1];
  const { floor, columns } = planSteps(now);
  const isLast = (m) => m === now;
  const change = now.net === 0 ? "level this month" : `${now.net > 0 ? "up" : "down"} ${money(Math.abs(now.net))} this month`;
  const [added, lost] = [sum(months, (m) => m.added.count), sum(months, (m) => m.lost.count)];
  return [
    { name: "Month", value: money(now.monthly), sub: `a month, ${change}. ${moved(now)}`, chart: "Recurring revenue this month, step by step", floor, columns,
      note: floor > 0 && `Columns start at ${money(floor)}` },
    { name: "Changes", value: signedMoney(sum(months, (m) => m.net)), sub: `a month over ${months.length} months. ${moved({ added: { count: added }, lost: { count: lost } })}`,
      chart: "Recurring revenue added and lost by month", legend: [["Added", CHART_BAR], ["Lost", CHART_ALERT]],
      columns: months.map((m) => ({
        ...monthColumn(m.month, isLast(m)), value: signedMoney(m.net), text: signedMoney(m.net),
        sub: `${m.added.count} added (${money(m.added.monthly)}), ${m.lost.count} lost (${money(m.lost.monthly)})`,
        bars: [{ from: 0, to: m.added.monthly, color: CHART_BAR }, { from: 0, to: -m.lost.monthly, color: CHART_ALERT }],
      })) },
    { name: "Total", value: signedMoney(now.monthly - months[0].monthly), sub: `a month since ${monthName(months[0].month)}`, chart: "Total recurring revenue by month",
      columns: months.map((m) => ({
        ...monthColumn(m.month, isLast(m)), value: money(m.monthly), sub: `a month, ${signedMoney(m.net)}`, text: compact(m.monthly), bars: solid(m.monthly, isLast(m) ? CHART_BAR : CHART_BAR_SOFT),
      })) },
  ];
}

// The end of each forecast week from booked work only, the careful of the two forecasts. A balance the bank feed could
// not give is said, never drawn from zero.
function cashWeeks({ cashForecast: cash }, errors) {
  const low = cash?.lowest?.booked;
  if (!cash?.week_ends?.length || !low) return blank("Weeks", cash, errors.cashForecast);
  const { bank_usd: bank, partial, card_owed_usd: owed, card_partial: cardPartial } = cash.opening;
  if (bank == null) return { name: "Weeks", value: "—", sub: "Bank balance unavailable" };
  const ends = cash.week_ends;
  const color = (week) => {
    if (week.booked < 0) return CHART_ALERT;
    return week.week_start === low.week_start ? CHART_BAR : CHART_BAR_SOFT;
  };
  return {
    name: "Weeks", value: money(low.usd), tone: low.usd < 0 ? "bad" : undefined, sub: `the week of ${day(low.week_start)}, the lowest of the next ${ends.length} weeks`,
    chart: "Cash at the end of each week", note: `Booked work only.${partial || cardPartial || owed == null ? " Some accounts are missing." : ""}`,
    columns: ends.map((week, i) => ({
      key: week.week_start, name: `Week of ${day(week.week_start)}`, label: i % 6 === 0 ? day(week.week_start) : "\u00a0",
      value: money(week.booked), tone: week.booked < 0 ? "bad" : undefined, sub: week.expected == null ? "from booked work" : `from booked work, ${money(week.expected)} with expected work`,
      text: compact(week.booked), bars: solid(week.booked, color(week)),
    })),
  };
}

const LATE = ["days_60", "days_90", "over_90"];
function cashOwed({ aging: feed }, errors) {
  if (!feed) return blank("Owed", feed, errors.aging);
  const late = sum(LATE, (key) => feed.aging[key] || 0);
  const total = feed.total_outstanding || 0;
  if (!(total > 0)) return { name: "Owed", value: money(0), sub: "owed" };
  return {
    name: "Owed", chart: "Money owed by age", value: money(late || total), tone: late > 0 ? "bad" : undefined,
    sub: late > 0 ? `is over 30 days late, out of ${money(total)} owed` : "owed, none over 30 days late",
    rows: AGING_LABELS.map(([key, label]) => ({
      key, label: key === "current" ? "Not late" : `${label} late`, amount: feed.aging[key] || 0, value: money(feed.aging[key] || 0), color: LATE.includes(key) ? CHART_ALERT : CHART_BAR,
    })),
  };
}

// The forecast is the owner's alone. For anyone else the card opens on what is owed.
export function buildMoneyCards(feeds, errors = {}) {
  const ownerOnly = errors.cashForecast?.status === 403;
  return [
    { id: "revenue", title: "Revenue", slides: [revenueMonth(feeds, errors), revenueYear(feeds, errors)] },
    { id: "services", title: "Services", slides: serviceSlides(feeds, errors) },
    { id: "recurring", title: "Recurring revenue", slides: recurringSlides(feeds, errors) },
    { id: "cash", title: "Cash", slides: [...(ownerOnly ? [] : [cashWeeks(feeds, errors)]), cashOwed(feeds, errors)] },
  ];
}
