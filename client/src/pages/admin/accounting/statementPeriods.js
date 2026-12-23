import { formatETDateOnly } from "../../../lib/timezone";

const pad = (value) => String(value).padStart(2, "0");

// First and last day of `length` months, starting `offset` months from today's.
function monthSpan(today, offset, length = 1) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7)) - 1 + offset;
  const start = new Date(Date.UTC(year, month, 1));
  const end = new Date(Date.UTC(year, month + length, 0));
  const text = (date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return { from: text(start), to: text(end) };
}

export function previousMonth(today) {
  return monthSpan(today, -1).from.slice(0, 7);
}

export function statementPeriods(today) {
  const year = Number(today.slice(0, 4));
  const monthInQuarter = (Number(today.slice(5, 7)) - 1) % 3;
  const lastMonth = monthSpan(today, -1);
  return [
    { key: "last-month", label: formatETDateOnly(lastMonth.from, { month: "long", year: "numeric" }), ...lastMonth },
    { key: "this-month", label: `${formatETDateOnly(today, { month: "long" })} to date`, from: `${today.slice(0, 7)}-01`, to: today },
    { key: "this-quarter", label: "Quarter to date", from: monthSpan(today, -monthInQuarter).from, to: today },
    { key: "last-quarter", label: "Last quarter", ...monthSpan(today, -monthInQuarter - 3, 3) },
    { key: "this-year", label: `${year} to date`, from: `${year}-01-01`, to: today },
    { key: "last-year", label: String(year - 1), from: `${year - 1}-01-01`, to: `${year - 1}-12-31` },
  ];
}
