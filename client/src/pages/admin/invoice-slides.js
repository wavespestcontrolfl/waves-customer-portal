// admin-ui-standard: v1
// The cards of the Dashboard tab in Invoices, from GET /admin/invoices/charts. Pure: no React, no fetches.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, row, timeOf } from "../../components/dashboard/slide-parts";
import { AGING_LABELS } from "../../lib/aging-buckets";
import { blankSlide, money } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

const AGE_COLORS = { current: CHART_BAR_SOFT, over_90: CHART_ALERT };

// Red only for money more than 90 days late.
function lateWords(aging) {
  const late = sum(AGING_LABELS.filter(([key]) => key !== "current"), ([key]) => aging[key]);
  if (Math.round(aging.over_90) > 0) return { tone: "bad", say: `${money(aging.over_90)} is more than 90 days late` };
  if (Math.round(late) > 0) return { say: `${money(late)} is late` };
  return { say: aging.current > 0 ? "Nothing is late" : "Nobody owes you anything" };
}

function late({ aging }) {
  const words = lateWords(aging);
  if (AGING_LABELS.every(([key]) => !aging[key])) return words;
  return { ...words, rows: AGING_LABELS.map(([key, label]) => row(key, key === "current" ? "Not due yet" : label, aging[key], AGE_COLORS[key] || CHART_BAR, money(aging[key]))) };
}

const daysText = (days) => (Math.round(days) < 1 ? "under a day" : `${Math.round(days)} ${Math.round(days) === 1 ? "day" : "days"}`);

// Compares the first and the last time with enough invoices to judge; without two, it says the average of them all.
function paidWords(buckets) {
  const [first, last] = [buckets.find((b) => b.paid >= ENOUGH), buckets.findLast((b) => b.paid >= ENOUGH)];
  if (!first || first === last) return `Invoices take ${daysText(sum(buckets, (b) => b.days * b.paid) / sum(buckets, (b) => b.paid))} to get paid`;
  const change = Math.round(last.days) - Math.round(first.days);
  const from = change === 0 ? "" : `, ${change < 0 ? "down" : "up"} from ${Math.round(first.days)}`;
  return `Invoices take ${daysText(last.days)} to get paid${from}`;
}

// A week or month in which nothing was paid has no point.
function daysToPay(feed) {
  const buckets = feed.buckets.filter((b) => b.paid > 0);
  if (!buckets.length) return { say: "No sent invoices were paid in this time" };
  return {
    say: paidWords(buckets), unfinished: feed.unfinished && buckets.at(-1) === feed.buckets.at(-1),
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: b.days, value: `${daysText(b.days)}, ${b.paid} paid`, text: `${Math.round(b.days)}` })),
  };
}

/** The two cards. A feed not read yet, or not readable, says so on each. */
export const invoiceSlides = ({ value, error }) => [["Late", late], ["Days to pay", daysToPay]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
