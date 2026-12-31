import { MEASURES, count, dollars, perCall, percent, total } from "./usage";

// The words over each Agents chart: `say` is what the chart shows, `sub` is one gray line on what it is. Every sentence
// is fixed and filled with the chart's own numbers. A claim the numbers cannot carry gives way to the plain total.

const STEADY_PCT = 5;
const MIN_CALLS = 20;
const WORDS = {
  tokens: { name: "Token use", amount: " tokens", moved: "Token use is", steady: "Token use held steady", share: "of the tokens go to", most: "uses it most" },
  usd: { name: "Spending", amount: "", moved: "Spending is", steady: "Spending held steady", share: "of the cost goes to", most: "spends the most on it" },
  calls: { name: "Calls", amount: " calls", moved: "Calls are", steady: "Calls held steady", share: "of the calls go to", most: "calls it most" },
};

const periodText = ({ days, skip }) => {
  if (days === 0) return "today";
  return skip ? "yesterday" : `last ${days} days`;
};

export const noCalls = (period) => `No calls ${period.days && !period.skip ? "in the " : ""}${periodText(period)}.`;

const shareText = (part, whole) => {
  const share = percent(part, whole);
  return share > 0 && share < 1 ? "under 1%" : `${Math.round(share)}%`;
};

const unpriced = (measure, t) => (measure === "usd" && t.unpricedCalls > 0 ? `, ${count(t.unpricedCalls)} ${t.unpricedCalls === 1 ? "call" : "calls"} not priced` : "");

// Which key paid, once calls say so: the free credit, the main key, and what was recorded before that was kept.
function paidBy(measure, t) {
  if (measure !== "usd" || !(t.creditUsd + t.mainUsd > 0)) return "";
  const older = t.usd - t.creditUsd - t.mainUsd;
  return `, ${dollars(t.creditUsd)} on free credit, ${dollars(t.mainUsd)} on the main key${older >= 0.005 ? `, ${dollars(older)} not marked` : ""}`;
}

// Percent moved against the same number of days before. Null when either stretch has too few calls, or a cost with
// calls missing from it.
export function change(usage, measure, pick = () => true) {
  if (!usage.before) return null;
  const now = total(usage.before.now.filter(pick));
  const prior = total(usage.before.prior.filter(pick));
  if (now.calls < MIN_CALLS || prior.calls < MIN_CALLS || !prior[measure]) return null;
  if (measure === "usd" && now.unpricedCalls + prior.unpricedCalls > 0) return null;
  return Math.round((now[measure] / prior[measure] - 1) * 100);
}

const by = (usage) => (usage.buckets.length > 1 ? ` by ${usage.unit}` : "");
const amountBy = (usage, measure, t) => `${MEASURES[measure].format(t[measure])}${measure === "calls" && t.calls === 1 ? " call" : WORDS[measure].amount}${by(usage)}, ${periodText(usage.period)}`;

export function measureWords(usage, measure, rows, pick) {
  const t = total(rows);
  const moved = change(usage, measure, pick);
  const sub = amountBy(usage, measure, t);
  const rest = measure === "calls" && t.errors > 0 ? ", failed in red" : `${paidBy(measure, t)}${unpriced(measure, t)}`;
  if (moved === null) return { say: WORDS[measure].name, sub: `${sub}${rest}` };
  const say = Math.abs(moved) < STEADY_PCT ? WORDS[measure].steady : `${WORDS[measure].moved} ${moved > 0 ? "up" : "down"} ${Math.abs(moved)}%`;
  return { say, sub: `${sub} vs the ${usage.period.days} days before${rest}` };
}

// A ranking of areas or models. `top` is { name, amount }.
export function rankWords({ usage, measure, t, top, kind }) {
  const { label, format } = MEASURES[measure];
  return {
    say: top?.amount > 0 ? `${shareText(top.amount, t[measure])} ${WORDS[measure].share} ${top.name}` : WORDS[measure].name,
    sub: `${label} by ${kind}, ${periodText(usage.period)}, ${format(t[measure])} total${unpriced(measure, t)}`,
  };
}

// `rates` is highest first: { name, rate }.
export function failureWords({ usage, t, rates }) {
  const overall = `${percent(t.errors, t.calls).toFixed(1)}%`;
  const clear = rates[0].rate > 0 && rates[0].rate.toFixed(1) !== rates[1].rate.toFixed(1);
  return {
    say: clear ? `Calls fail most in ${rates[0].name}` : `${overall} of calls failed`,
    sub: `Failed calls by area, ${periodText(usage.period)}, ${overall} overall`,
  };
}

// One model: the lane that used it most. `lanes` is every lane that called it, highest first: { name, amount }. A lane
// whose calls all failed used nothing, and still counts as one that calls it.
export function modelWords({ usage, measure, rows, lanes, whole }) {
  const t = total(rows);
  const [first, second] = lanes;
  const sub = `${amountBy(usage, measure, t)}, ${shareText(t[measure], whole)} of the total${unpriced(measure, t)}`;
  if (!second) return { say: `Only ${first.name} uses it`, sub };
  return { say: first.amount > second.amount && !unpriced(measure, t) ? `${first.name} ${WORDS[measure].most}` : WORDS[measure].name, sub };
}

export function laneCallWords(usage, t) {
  if (!t.errors) return { say: "No calls failed", sub: amountBy(usage, "calls", t) };
  return { say: `${count(t.errors)} of ${count(t.calls)} ${t.calls === 1 ? "call" : "calls"} failed`, sub: `Calls${by(usage)}, ${periodText(usage.period)}, failed ones in red` };
}

// What a call costs in this lane beside its area, or beside every lane when it is alone in its area.
export function perCallWords(usage, lane, area, all) {
  const each = (t) => t.usd / t.calls;
  const [other, name] = area.calls > lane.calls ? [area, "its area"] : [all, "all lanes"];
  const sub = `Cost per call, ${periodText(usage.period)}`;
  const fair = lane.calls >= MIN_CALLS && other.calls > lane.calls && other.usd > 0 && other.unpricedCalls === 0;
  if (!fair) return { say: `${perCall(each(lane))} a call`, sub: `${sub}${unpriced("usd", lane)}` };
  const moved = Math.round((each(lane) / each(other) - 1) * 100);
  if (Math.abs(moved) < STEADY_PCT) return { say: `A call costs about the same as ${name}`, sub };
  return { say: `A call costs ${Math.abs(moved)}% ${moved > 0 ? "more" : "less"} than ${name}`, sub };
}

// What the subscriptions cost a month. `companies` is highest first: { name, amount }.
export function subscriptionWords(companies) {
  const all = companies.reduce((t, c) => t + c.amount, 0);
  const most = companies.filter((c) => Math.round(c.amount) === Math.round(companies[0].amount)).map((c) => c.name);
  const sub = `Cost a month by company, ${dollars(all)} total`;
  if (companies.length === 1) return { say: `Every subscription is ${most[0]}`, sub };
  if (most.length > 1) return { say: `${new Intl.ListFormat("en-US").format(most)} cost the most, ${dollars(companies[0].amount)} each`, sub };
  return { say: `${shareText(companies[0].amount, all)} of the subscription cost goes to ${most[0]}`, sub };
}

// What the portal's own calls cost. `api` is the server's sum, its companies highest first: { company, usd }.
export function apiCostWords(api, nameOf) {
  const [top] = api.companies;
  return {
    say: `${shareText(top.usd, api.usd)} of the API cost goes to ${nameOf(top.company)}`,
    sub: `Estimated API cost by company, last ${api.days} days, ${dollars(api.usd)} total${paidBy("usd", api)}${unpriced("usd", api)}`,
  };
}
