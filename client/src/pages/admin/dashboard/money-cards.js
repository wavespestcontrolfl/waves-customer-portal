// admin-ui-standard: v1
// The Overview's slider cards (owner 2026-12-24), built from the dashboard's feeds. Customers won and Profit are in
// growth-cards.js. Pure: no React, no fetches. A card is { id, title, slides }; SliderCard.jsx and RoundedColumns.jsx draw them.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, fmtMoneyCompact } from "../../../components/dashboard/chartPrimitives";
import { formatETDateOnly } from "../../../lib/timezone";
import { customerSlides, profitSlides } from "./growth-cards";
import { blankSlide as blank, money, percent, signedMoney } from "./key-numbers";

const day = (date) => formatETDateOnly(date, { month: "short", day: "numeric" });
const monthName = (date) => formatETDateOnly(date, { month: "long", year: "numeric" });
export const compact = (n) => (n < 0 ? `−${fmtMoneyCompact(-n)}` : fmtMoneyCompact(n)).replace(".0k", "k");
export const sum = (rows, pick) => rows.reduce((total, row) => total + pick(row), 0);
const solid = (to, color = CHART_BAR) => [{ from: 0, to, color }];

export const monthColumn = (month, last) => ({ key: month, name: last ? `${monthName(month)} so far` : monthName(month), label: formatETDateOnly(month, { month: "narrow" }) });

function against(now, before) {
  const gap = Math.round(now - before);
  if (gap === 0) return "level";
  return `${money(Math.abs(gap))} ${gap > 0 ? "ahead" : "behind"}`;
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
    name: "Month", say: `${money(now.totals.revenue)} so far, ${against(now.totals.revenue, before.totals.revenue)}`, sub: "Revenue by week, beside the same days last month",
    columns, legend: [["This month", CHART_BAR], ["Last month", CHART_BAR_SOFT]],
  };
}

function revenueYear({ revenueByMonth: feed }, errors) {
  const first = feed?.months.findIndex((m) => m.total > 0) ?? -1;
  if (first < 0) return blank("Year", feed, errors.revenueByMonth);
  const months = feed.months.slice(first);
  const best = months.reduce((a, b) => (b.total > a.total ? b : a));
  return {
    name: "Year", say: `${formatETDateOnly(best.month, { month: "long" })} was your best month`, sub: `Revenue by month, ${money(sum(months, (m) => m.total))} in all`,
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

function serviceRows(name, services, when, note) {
  const ranked = inOrder(services);
  if (!ranked.length) return { name, say: "No priced work yet", sub: `Completed work by service, ${when}`, note };
  const total = sum(ranked, ([, amount]) => amount);
  return {
    name, note, say: `${serviceName(ranked[0][0])} is ${share(ranked[0][1], total)} of the work`, sub: `Completed work by service, ${when}: ${money(total)}`,
    rows: ranked.map(([service, amount], i) => ({ key: service, label: serviceName(service), amount, value: money(amount), color: i === 0 ? CHART_BAR : CHART_BAR_SOFT })),
  };
}

function serviceMonths(months, top) {
  const now = months[months.length - 1];
  return {
    name: "Trend", say: `${money(now.services[top] || 0)} of ${serviceName(top)} so far`, sub: `Completed work by month, ${serviceName(top)} and the rest`,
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
    serviceRows("Month", now.services, "this month", missing),
    serviceMonths(months, inOrder(year)[0][0]),
    serviceRows("Year", year, `last ${months.length} months`),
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

function againstLost(net) {
  if (Math.round(net) === 0) return "Added and lost plans are even";
  return net < 0 ? "Lost plans beat added plans" : "Added plans beat lost plans";
}

// Of the plan dollars coming in a year ago, what still comes in.
function keptSlide(kept) {
  if (!kept) return blank("Kept", {});
  if (kept?.pct == null) return { name: "Kept", say: "No plans that old yet", sub: "Plan dollars from a year ago" };
  const left = Math.max(0, kept.monthly - kept.keptMonthly);
  return {
    name: "Kept", say: `You kept ${percent(kept.pct)}`, sub: `Of ${money(kept.monthly)} a month in plans a year ago`,
    rows: [{ key: "kept", label: "Still coming in", amount: kept.keptMonthly, value: money(kept.keptMonthly) }, { key: "left", label: "Lost", amount: left, value: money(left), color: CHART_ALERT }],
  };
}

function recurringSlides({ recurringPlansBridge: bridge }, errors) {
  const months = bridge?.months;
  if (!months?.length) return [blank("Month", bridge, errors.recurringPlansBridge)];
  const now = months[months.length - 1];
  const { floor, columns } = planSteps(now);
  const isLast = (m) => m === now;
  const change = (net, when) => (Math.round(net) === 0 ? `Level ${when}` : `${net > 0 ? "Up" : "Down"} ${money(Math.abs(net))} ${when}`);
  const [net, grown] = [sum(months, (m) => m.net), now.monthly - months[0].monthly];
  const bad = (n) => (Math.round(n) < 0 ? "bad" : undefined);
  const [added, lost] = [sum(months, (m) => m.added.count), sum(months, (m) => m.lost.count)];
  return [
    { name: "Month", say: change(now.net, "this month"), tone: bad(now.net), sub: `${money(now.monthly)} a month. ${moved(now)}`, floor, columns,
      note: floor > 0 && `Columns start at ${money(floor)}` },
    { name: "Changes", say: againstLost(net), tone: bad(net), sub: `Plan dollars by month. ${moved({ added: { count: added }, lost: { count: lost } })}`,
      legend: [["Added", CHART_BAR], ["Lost", CHART_ALERT]],
      columns: months.map((m) => ({
        ...monthColumn(m.month, isLast(m)), value: signedMoney(m.net), text: signedMoney(m.net),
        sub: `${m.added.count} added (${money(m.added.monthly)}), ${m.lost.count} lost (${money(m.lost.monthly)})`,
        bars: [{ from: 0, to: m.added.monthly, color: CHART_BAR }, { from: 0, to: -m.lost.monthly, color: CHART_ALERT }],
      })) },
    { name: "Total", say: change(grown, `since ${monthName(months[0].month)}`), tone: bad(grown), sub: "Total plan dollars a month",
      columns: months.map((m) => ({
        ...monthColumn(m.month, isLast(m)), value: money(m.monthly), sub: `a month, ${signedMoney(m.net)}`, text: compact(m.monthly), bars: solid(m.monthly, isLast(m) ? CHART_BAR : CHART_BAR_SOFT),
      })) },
    keptSlide(bridge.kept),
  ];
}

// The end of each forecast week from booked work only, the careful of the two forecasts. A balance the bank feed could
// not give is said, never drawn from zero.
function cashWeeks({ cashForecast: cash }, errors) {
  const low = cash?.lowest?.booked;
  if (!cash?.week_ends?.length || !low) return blank("Weeks", cash, errors.cashForecast);
  const { bank_usd: bank, partial, card_owed_usd: owed, card_partial: cardPartial } = cash.opening;
  if (bank == null) return { name: "Weeks", say: "Bank balance unavailable" };
  const ends = cash.week_ends;
  const color = (week) => {
    if (week.booked < 0) return CHART_ALERT;
    return week.week_start === low.week_start ? CHART_BAR : CHART_BAR_SOFT;
  };
  return {
    name: "Weeks", say: low.usd < 0 ? `Cash short the week of ${day(low.week_start)}` : `Cash stays above ${money(Math.floor(low.usd / 100) * 100)}`, tone: low.usd < 0 ? "bad" : undefined,
    sub: `Cash at the end of each week, next ${ends.length} weeks`, note: `Booked work only.${partial || cardPartial || owed == null ? " Some accounts are missing." : ""}`,
    columns: ends.map((week, i) => ({
      key: week.week_start, name: `Week of ${day(week.week_start)}`, label: i % 6 === 0 ? day(week.week_start) : "\u00a0",
      value: money(week.booked), tone: week.booked < 0 ? "bad" : undefined, sub: week.expected == null ? "from booked work" : `from booked work, ${money(week.expected)} with expected work`,
      text: compact(week.booked), bars: solid(week.booked, color(week)),
    })),
  };
}

// The forecast is the owner's alone, so nobody else gets the Cash card.
export function buildMoneyCards(feeds, errors = {}) {
  const ownerOnly = errors.cashForecast?.status === 403;
  return [
    { id: "revenue", title: "Revenue", slides: [revenueMonth(feeds, errors), revenueYear(feeds, errors)] },
    { id: "services", title: "Services", slides: serviceSlides(feeds, errors) },
    { id: "recurring", title: "Recurring revenue", slides: recurringSlides(feeds, errors) },
    { id: "customers", title: "Customers won", slides: customerSlides(feeds, errors) },
    { id: "profit", title: "Profit", slides: profitSlides(feeds, errors) },
    ...(ownerOnly ? [] : [{ id: "cash", title: "Cash", slides: [cashWeeks(feeds, errors)] }]),
  ];
}
