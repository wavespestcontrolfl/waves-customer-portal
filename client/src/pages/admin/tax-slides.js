// admin-ui-standard: v1
// The two chart cards of the Taxes overview, from GET /admin/tax/charts. Pure: no React, no fetches.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { day, longMonth, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { compact } from "./dashboard/money-cards";

const COSTS = [["jobs", "Job costs"], ["office", "Running the office"], ["wear", "Wear on equipment"]];
const moved = (part) => part.revenue !== 0 || COSTS.some(([key]) => part[key] !== 0);

export function keepWords({ revenue, profit }) {
  if (Math.round(profit) < 0) return { say: `You lost ${money(-profit)}`, tone: "bad" };
  if (Math.round(profit) === 0) return { say: "You broke even" };
  const cents = Math.round((profit / revenue) * 100);
  return { say: cents < 1 ? "You keep less than a cent of every dollar" : `You keep ${cents} ${cents === 1 ? "cent" : "cents"} of every dollar` };
}

// Every bar is on one scale. It is the money in, unless a cost or the loss is bigger.
function whereItGoes({ total }) {
  if (!moved(total)) return { say: "No money in or out yet" };
  return {
    ...keepWords(total), whole: Math.max(total.revenue, Math.abs(total.profit), ...COSTS.map(([key]) => total[key])),
    note: total.wearComplete ? null : "Wear on some equipment is not counted yet.",
    rows: [
      row("revenue", "Money in", total.revenue, CHART_BAR, money(total.revenue)),
      ...COSTS.map(([key, label]) => row(key, label, total[key], CHART_BAR_SOFT, money(-total[key]))),
      row("profit", total.profit < 0 ? "Loss" : "Profit", Math.abs(total.profit), total.profit < 0 ? CHART_ALERT : CHART_BAR, money(total.profit)),
    ],
  };
}

const lostOr = (profit) => (profit < 0 ? `You lost ${money(-profit)}` : `Profit was ${money(profit)}`);

// Compares the first and the last that ended: a month still running has not had all its bills.
function overWords(feed, buckets) {
  const ended = feed.unfinished ? buckets.filter((b) => b !== feed.buckets.at(-1)) : buckets;
  const [first, last] = [ended[0] || buckets[0], ended.at(-1) || buckets[0]];
  const nameOf = (b) => (feed.unit === "month" ? longMonth(b.start) : day(b.start));
  const [now, before] = [Math.round(last.profit), Math.round(first.profit)];
  if (first === last || now < 0) return { say: `${lostOr(now)} ${feed.unit === "month" ? "in" : "from"} ${nameOf(last)}`, tone: now < 0 ? "bad" : undefined };
  if (now === before) return { say: `Profit is level with ${nameOf(first)}` };
  return { say: `Profit is ${now > before ? "up" : "down"} ${money(Math.abs(now - before))} since ${nameOf(first)}` };
}

function overTime(feed) {
  const start = feed.buckets.findIndex(moved);
  if (start < 0) return { say: "No money in or out yet" };
  const buckets = feed.buckets.slice(start);
  return {
    ...overWords(feed, buckets), unfinished: feed.unfinished,
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: b.profit, value: b.profit < 0 ? `${money(-b.profit)} lost` : money(b.profit), text: compact(b.profit), tone: b.profit < 0 ? "bad" : undefined })),
  };
}

/** The two cards. A feed not read yet, or not readable, says so on each. */
export const taxSlides = ({ value, error }) => [["Profit", whereItGoes], ["Profit over time", overTime]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
