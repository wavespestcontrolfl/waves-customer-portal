// Headlines for the newsletter and discount charts. How they work: chartHeadlines.js.
import { leader, pct } from "../components/dashboard/slide-parts";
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

export function discountsHeadline({ rows, total }) {
  if (!(total > 0)) return { say: "No discounts given yet", sub: "Discounts by name" };
  const top = soleLeader(rows, (row) => row.given);
  const sub = `Discounts by name, ${dollars(total)} given`;
  if (!top) return { say: "No one discount leads", sub };
  return { say: top.given * 2 > total ? `${top.name} is over half of discounts` : `${top.name} costs the most`, sub };
}

// Fewer people than this say nothing about the rest.
const FEW_READERS = 5;

export function campaignHeadline({ opened = 0, delivered }) {
  const name = "Results";
  return delivered >= FEW_READERS ? { say: `${pct(opened, delivered)}% opened it`, sub: name } : { say: name };
}

export function quizHeadline({ question, responses, answers }) {
  const top = responses >= FEW_READERS && leader(answers, (a) => a.count);
  return top ? { say: `${top.label} got the most answers, ${pct(top.count, responses)}%`, sub: question } : { say: question };
}

export function reactionsHeadline({ great = 0, total }) {
  const name = "Reader reactions";
  return total >= FEW_READERS ? { say: `${pct(great, total)}% of reactions were good`, sub: `${name}, ${total}` } : { say: name, sub: `${total} so far` };
}
