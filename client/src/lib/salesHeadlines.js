// Headlines for the newsletter and discount charts. How they work: chartHeadlines.js.
import { dollars, soleLeader } from "./chartHeadlines";

// Two that share the top are both named. More than two is no story.
function tied(rows) {
  const most = Math.max(...rows.map((row) => row.amount));
  const top = rows.filter((row) => row.amount === most);
  return most > 0 && top.length === 2 ? `${top[0].label} and ${top[1].label} tie` : "No clear leader";
}

// A count by reason or channel.
export function leaderHeadline(rows, sub) {
  const top = soleLeader(rows, (row) => row.amount);
  return { say: top ? `${top.label} leads` : tied(rows), sub };
}

// A close rate over fewer visits than this says little.
const FEW_VISITS = 5;
export function closeRateHeadline(rows, sub) {
  const enough = rows.filter((row) => row.showed >= FEW_VISITS);
  if (enough.length < 2) return { say: "Too few visits to compare", sub };
  const top = soleLeader(enough, (row) => row.amount);
  return { say: top ? `${top.label} closes best` : tied(enough), sub };
}

export function newsletterHeadline(rates) {
  const latest = rates.at(-1);
  const earlier = rates.slice(0, -1);
  const read = `${Math.round(latest * 100)}%`;
  const place = (word) => ({ say: `${word} open rate of ${rates.length} sends`, sub: `Newsletter open rate by send, latest ${read}` });
  if (earlier.length >= 3 && earlier.every((rate) => rate < latest)) return place("Best");
  if (earlier.length >= 3 && earlier.every((rate) => rate > latest)) return place("Lowest");
  return { say: `${read} opened the latest newsletter`, sub: `Open rate by send, last ${rates.length} sends` };
}

export function discountsHeadline({ rows, total }) {
  if (!(total > 0)) return { say: "No discounts given yet", sub: "Discounts by name" };
  const top = soleLeader(rows, (row) => row.given);
  const sub = `Discounts by name, ${dollars(total)} given`;
  if (!top) return { say: `${dollars(total)} given`, sub: "Discounts by name" };
  return { say: top.given * 2 > total ? `${top.name} is over half of discounts` : `${top.name} costs the most`, sub };
}
