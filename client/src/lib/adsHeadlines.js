// Headlines for the ads, lead and link charts. How they work: chartHeadlines.js.
import { ENOUGH, leader, pct } from "../components/dashboard/slide-parts";
import { count, dollars } from "./chartHeadlines";

export function adFunnelHeadline({ leads, finished }) {
  const sub = "Acquisition funnel, last 30 days";
  if (!(leads >= ENOUGH)) return { say: "Acquisition funnel", sub: "Last 30 days" };
  return { say: `${count(finished)} of ${count(leads)} ad leads became finished jobs`, sub };
}

// Revenue with no known source has no name to give, so it leads only as a gap.
export function adRevenueHeadline({ sources, total }) {
  const name = "Revenue by source";
  const sub = `${name}, ${dollars(total)} in all`;
  const top = leader(sources, (s) => Number(s.revenue) || 0);
  if (!top) return { say: name, sub: `${dollars(total)} in all` };
  if (top.sourceKey === "website") return { say: `${dollars(top.revenue)} of revenue has no known source`, sub };
  return { say: `${top.source} brings in the most, ${pct(top.revenue, total)}% of revenue`, sub };
}

export function finishedJobsHeadline({ leads, completed }) {
  const name = "Leads to finished jobs";
  return leads >= ENOUGH ? { say: `${count(completed)} of ${count(leads)} leads became finished jobs`, sub: name } : { say: name };
}

export function adReturnHeadline({ adSpend, roas }) {
  const name = "Money in and out";
  if (!(adSpend > 0) || roas == null) return { say: name };
  return { say: `Every $1 of ads brought in $${Number(roas).toFixed(2).replace(".00", "")}`, sub: name, bad: roas < 1 };
}

export function openPlacesHeadline(weeks) {
  const open = weeks.reduce((sum, week) => sum + week.open, 0);
  const span = `these ${weeks.length} weeks`;
  const say = open > 0 ? `Matt has ${count(open)} open ${open === 1 ? "place" : "places"} over ${span}` : `Matt is fully booked for ${span}`;
  return { say, sub: "Matt's open places by week" };
}

// What the Local Services agent wants for the open places. `spend` is its advice (lsa-spend-plan.js), null when there is none.
// The number of places is in the line below it and in the capacity card, so the sentence says only what they are worth.
export function lsaAgentHeadline({ open, spend }, mattOnly) {
  const whose = mattOnly ? "Matt's open places" : "The open places";
  return { say: spend ? `${whose} are worth ${dollars(spend.week)} a week of ads` : `${whose}: ${count(open)}`, sub: "Open places in the next 14 days" };
}

// Money per customer only once there is one, and only when the cost of every lead is in: part of the cost would read too low.
export function lsaLeadsHeadline({ leads, costed, customers, spend }) {
  const sub = "Paid leads by area, last 90 days";
  const say = `${count(customers)} of ${count(leads)} paid leads became ${customers === 1 && leads === 1 ? "a customer" : "customers"}`;
  return { say: customers > 0 && spend > 0 && costed === leads ? `${say}, ${dollars(spend / customers)} each` : say, sub };
}

const CHANNEL_WORDS = { call: "phone", form: "web form", sms: "text", web: "the website" };
export function channelHeadline(channels) {
  const name = "Channel mix";
  const known = channels.filter((c) => c.channel !== "unknown");
  const top = channels.reduce((sum, c) => sum + c.leads, 0) >= ENOUGH && leader(known, (c) => c.leads);
  if (!top) return { say: name, sub: "First contact" };
  return { say: `${top.pctOfTotal}% of leads first came in by ${CHANNEL_WORDS[top.channel] || top.channel.replace(/_/g, " ")}`, sub: `${name}, first contact` };
}

const LINK_WORDS = { branded: "Our name", keyword_rich: "Service words", naked_url: "Web address", generic: "Plain words", other: "Other" };
export const linkTextRows = (types) => Object.entries(types).sort(([, a], [, b]) => b - a)
  .map(([key, amount]) => ({ key, amount, label: LINK_WORDS[key] || key.replace(/_/g, " "), value: count(amount) }));

export function linkTextHeadline(types) {
  const name = "Link text on other sites";
  const rows = linkTextRows(types);
  const all = rows.reduce((sum, row) => sum + row.amount, 0);
  const named = pct(types.branded || 0, all);
  if (all < ENOUGH) return { say: name };
  if (named > 50) return { say: `Most links use our name, ${named}%`, sub: name };
  return { say: `${named}% of links use our name`, sub: name };
}
