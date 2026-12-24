// Headlines for the consultation, newsletter and discount charts. How they work: chartHeadlines.js.
import { MIN_BASE, dollars, soleLeader } from "./chartHeadlines";

export function consultationHeadline({ booked, won, open, noShow, topReason }) {
  if (booked >= MIN_BASE && noShow / booked >= 0.25) return { figure: noShow, line: `of ${booked} booked did not show`, bad: true };
  if (topReason && topReason.count >= 5 && topReason.count * 2 > topReason.total) {
    return { figure: topReason.count, line: `of ${topReason.total} lost sales: ${topReason.label}`, bad: true };
  }
  return { figure: won, line: `of ${booked} booked became customers${open > 0 ? `, ${open} still open` : ""}` };
}

export function newsletterHeadline(rates) {
  const latest = rates.at(-1);
  const earlier = rates.slice(0, -1);
  const best = earlier.length >= 3 && earlier.every((rate) => rate < latest);
  const lowest = earlier.length >= 3 && earlier.every((rate) => rate > latest);
  const place = best || lowest ? `, the ${best ? "best" : "lowest"} of ${rates.length} sends` : "";
  return { figure: `${Math.round(latest * 100)}%`, line: `opened the latest newsletter${place}` };
}

export function discountsHeadline({ rows, total }) {
  if (!(total > 0)) return { figure: "$0", line: "given so far" };
  const top = soleLeader(rows, (row) => row.given);
  const most = top ? `, ${top.given * 2 > total ? "over half" : "most"} on ${top.name}` : "";
  return { figure: dollars(total), line: `given${most}` };
}
