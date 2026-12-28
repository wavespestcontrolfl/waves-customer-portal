// Headlines for the money owed and bookkeeping charts. How they work: chartHeadlines.js.
import { leader, pct } from "../components/dashboard/slide-parts";
import { dollars } from "./chartHeadlines";

// A few cents still count, so they never read as $0 or as all clear.
const owed = (amount) => (amount < 1 ? "Less than $1" : dollars(amount));

// The dialog's own figures already say how much is past due, so this says how late it is.
export function agingHeadline(amounts) {
  const sub = "Money owed by age";
  const over90 = Number(amounts.over_90) || 0;
  const late = Object.entries(amounts).some(([key, amount]) => key !== "current" && Number(amount) > 0);
  if (over90 > 0) return { say: `${owed(over90)} is more than 90 days late`, sub, bad: true };
  return { say: late ? "Nothing is more than 90 days late" : "Nothing is late", sub };
}

export function termsHeadline(rows) {
  const name = "Money owed by terms";
  const all = rows.reduce((sum, row) => sum + row.amount, 0);
  const top = leader(rows, (row) => row.amount);
  return top ? { say: `${top.label} payers owe the most, ${pct(top.amount, all)}%`, sub: name } : { say: name };
}

export function bankCoverageHeadline(months) {
  const sub = "Bank spending found in the books, by month";
  const missing = months.reduce((sum, m) => sum + m.unexplained, 0);
  return { say: missing > 0 ? `${owed(missing)} of bank spending is not in the books` : "All bank spending is in the books", sub };
}
