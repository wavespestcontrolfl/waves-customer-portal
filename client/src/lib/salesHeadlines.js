// Titles for the consultation, newsletter and discount charts. How titles work: chartHeadlines.js.
import { MIN_BASE, dollars, soleLeader } from "./chartHeadlines";

export function consultationTitle({ booked, won, open, noShow, topReason }) {
  if (booked >= MIN_BASE && noShow / booked >= 0.25) return `${noShow} of ${booked} booked consultations were no-shows`;
  if (topReason && topReason.count >= 5 && topReason.count * 2 > topReason.total) {
    return `${topReason.label} is behind ${topReason.count} of the ${topReason.total} sales we lost`;
  }
  const waiting = open > 0 ? `, and ${open} ${open === 1 ? "is" : "are"} still open` : "";
  return `${won} of ${booked} booked consultations became customers${waiting}`;
}

export function newsletterTitle(rates) {
  const latest = rates.at(-1);
  const earlier = rates.slice(0, -1);
  if (earlier.length >= 3 && earlier.every((rate) => rate < latest)) return `The latest newsletter had the best open rate in ${rates.length} sends`;
  if (earlier.length >= 3 && earlier.every((rate) => rate > latest)) return `The latest newsletter had the lowest open rate in ${rates.length} sends`;
  return `${Math.round(latest * 100)}% of people opened the latest newsletter`;
}

export function discountsTitle({ rows, total }) {
  if (!(total > 0)) return "No discounts given yet";
  const top = soleLeader(rows, (row) => row.given);
  if (top && top.given * 2 > total) return `${top.name} is over half of the ${dollars(total)} we gave away`;
  return `We gave away ${dollars(total)} in discounts${top ? `, most through ${top.name}` : ""}`;
}
