// Picture only: made-up numbers.
import { useState } from "react";
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { row, timeOf } from "../../components/dashboard/slide-parts";
import { ChartGrid, PeriodSelect } from "../../components/dashboard/ChartsTab";
import { compact } from "./dashboard/money-cards";
import { money } from "./dashboard/key-numbers";
import { formatETDateOnly } from "../../lib/timezone";
const d = (x) => formatETDateOnly(x, { month: "short", day: "numeric" });
const ends = { "07": 31, "08": 31, "09": 30, 10: 31, 11: 30, 12: 26 };
const buckets = Object.entries(ends).sort().map(([m, e]) => ({ start: `2026-${m}-01`, end: `2026-${m}-${e}` }));
const feed = { unit: "month", unfinished: true, buckets };
const month = (i) => timeOf(buckets[i], feed);
const rows = (list) => list.map(([label, n, value], i) => row(label, label, n, i ? CHART_BAR_SOFT : CHART_BAR, value ?? `${n}`));
function Tab({ slides }) {
  const [period, set] = useState("6m");
  return <div className="grid gap-3"><div className="flex justify-end"><PeriodSelect period={period} onPick={set} /></div><ChartGrid slides={slides} fit /></div>;
}
const joined = [14, 17, 13, 19, 22, 15], left = [6, 5, 8, 6, 4, 3];
const stay = [86, 88, 84, 91, 90, 93];
const customers = [
  { name: "Joined and left", say: "68 more plans joined than left", unfinished: true, legend: [["Joined", CHART_BAR], ["Left", CHART_BAR_SOFT]],
    line: joined.map((n, i) => ({ ...month(i), amount: n, soft: left[i], value: `${n} joined, ${left[i]} left`, text: `${n}` })) },
  { name: "Why they leave", say: "Moving away is the top reason plans end", rows: rows([["Moving away", 11], ["Price", 8], ["Results", 5], ["No longer needed", 4], ["Competitor", 2], ["No reason given", 2]]) },
  { name: "Still here", say: "93% are still here 90 days after joining",
    line: stay.map((n, i) => { const m = ["Apr", "May", "Jun", "Jul", "Aug", "Sep"][i]; return { key: m, name: `Joined in ${m}`, label: m[0], amount: n, value: `${n}% still here`, text: `${n}%` }; }) },
];
const days = [11, 10, 12, 9, 7, 6];
const invoices = [
  { name: "Late", say: "$1,240 is more than 90 days late", tone: "bad", rows: [["Not due yet", 6820], ["1 to 30 days", 3150], ["31 to 60 days", 1480], ["61 to 90 days", 620], ["Over 90 days", 1240]]
    .map(([l, n], i) => row(l, l, n, i === 4 ? CHART_ALERT : i ? CHART_BAR : CHART_BAR_SOFT, money(n))) },
  { name: "Days to pay", say: "Invoices get paid in 6 days, down from 11", unfinished: true,
    line: days.map((n, i) => ({ ...month(i), amount: n, value: `${n} days to pay`, text: `${n}` })) },
];
export const CustomersCharts = () => <Tab slides={customers} />;
export const InvoicesCharts = () => <Tab slides={invoices} />;

const KIND = { payroll: "Payroll", products_fuel: "Products and fuel", repeating_bills: "Repeating bills", taxes: "Taxes", ai_software: "AI and software", planned: "Planned items", other_spending: "Other spending" };
export function ForecastCharts({ forecast, floorCents }) {
  const { weeks, lowest } = forecast;
  const low = lowest.expected, floor = floorCents / 100, under = low.usd < floor;
  const out = {};
  weeks.forEach((w) => Object.entries(w.money_out).forEach(([k, v]) => { out[k] = (out[k] || 0) + v; }));
  const list = Object.entries(out).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const all = list.reduce((s, [, v]) => s + v, 0);
  const slides = [
    { name: "Cash", tone: under ? "bad" : undefined,
      say: under ? `Cash drops ${money(floor - low.usd)} under your ${money(floor)} floor the week of ${d(low.week_start)}` : `Cash dips to ${money(low.usd)} the week of ${d(low.week_start)}`,
      legend: [["With new work", CHART_BAR], ["Booked only", CHART_BAR_SOFT]],
      line: weeks.map((w) => ({ key: w.week_start, name: `Week of ${d(w.week_start)}`, label: d(w.week_start), amount: w.end_expected, soft: w.end_booked, value: `${money(w.end_expected)}, ${money(w.end_booked)} booked only`, text: compact(w.end_expected) })) },
    { name: "Going out", say: `Payroll takes ${Math.round(list[0][1] / all * 100)}% of the money going out`, rows: rows(list.map(([k, v]) => [KIND[k] || k, v, money(v)])) },
  ];
  return <div className="mb-4"><ChartGrid slides={slides} fit /></div>;
}
