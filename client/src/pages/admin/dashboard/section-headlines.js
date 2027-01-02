// admin-ui-standard: v1
// The headline of each Overview report that is not a slider card: what it shows once it is read, with its name and time in
// the gray line. Pure: no React, no fetches. Too little to say, or nothing read yet, keeps the name as the title.
import { fmtInt } from "../../../components/dashboard/chartPrimitives";
import { ENOUGH, leader, pct } from "../../../components/dashboard/slide-parts";
import { formatETDate } from "../../../lib/timezone";
import { money } from "./key-numbers";
import { sum } from "./money-cards";

// Red only for what failed or was lost.
const red = (head, bad) => (bad ? { ...head, bad: true } : head);
const headed = (name, say, ...facts) => ({ title: say || name, sub: [say && name, ...facts].filter(Boolean).join(" · ") || undefined });

export function revenueHead(revenue, compare) {
  const { deltas, against } = compare || {};
  const delta = deltas?.revenue;
  const before = against?.label?.toLowerCase();
  const say = delta === 0 ? `Revenue is level with ${before}` : `Revenue is ${delta > 0 ? "up" : "down"} ${Math.abs(delta)}% on ${before}`;
  return headed("Revenue", delta != null && before && say, formatETDate(new Date(), { month: "long", year: "numeric" }), money(revenue));
}

export function cityHead(feed, when) {
  const top = leader((feed?.cities || []).filter((c) => !["Other", "Unknown"].includes(c.city)), (c) => c.revenue);
  return headed("Revenue by city", top && `${top.city} brings in the most, ${pct(top.revenue, feed.total)}% of revenue`, feed && money(feed.total || 0), feed && when);
}

export function serviceLineHead(feed, when) {
  const top = leader((feed?.lines || []).filter((line) => line.close_rate != null && line.resolved >= ENOUGH), (line) => line.close_rate);
  return headed("By service line", top && `${top.label || top.key} closes the most often, ${top.close_rate}% of the time`, when);
}

// The card under it lists every channel, however few its customers, so any of them can lead.
export function leadSourceHead(feed) {
  const top = leader(feed?.channels || [], (c) => c.profitAfterCost);
  return headed("Lead sources", top && `${top.source} makes the most profit, ${money(top.profitAfterCost)}`, "Last 90 days");
}

// One source can have several numbers, each a row of its own.
export function attributionHead(feed, when) {
  const bySource = new Map();
  for (const { name, leads } of feed?.sources || []) bySource.set(name, (bySource.get(name) || 0) + (leads || 0));
  const sources = [...bySource].map(([name, leads]) => ({ name, leads }));
  const top = leader(sources.filter(({ name }) => name && name !== "Unattributed"), (s) => s.leads);
  return headed("Marketing attribution", top && `${top.name} brings in the most leads, ${top.leads} of ${sum(sources, (s) => s.leads)}`, when);
}

export function funnelHead(feed, when) {
  const { leads, completed } = feed?.totals || {};
  return headed("Lead funnel", leads >= ENOUGH && `${pct(completed, leads)}% of leads are won, ${completed} of ${leads}`, when, feed && `paid ${fmtInt(feed.paid?.leads || 0)}`, feed && `organic ${fmtInt(feed.organic?.leads || 0)}`);
}

// Every booked cost is taken off but interest, depreciation and the owner's home (server/services/book-costs.js).
export function ebitdaHead(books) {
  const { revenue, ebitda } = books || {};
  let say = null;
  if (ebitda < 0) say = `Costs are ${money(-ebitda)} more than revenue so far this month`;
  else if (revenue > 0) say = `${pct(ebitda, revenue)}% of revenue is left after costs so far this month`;
  return red(headed("EBITDA", say), ebitda < 0);
}

export function techHead(techs, when) {
  const top = leader((techs || []).filter((tech) => !tech.unassigned), (tech) => tech.revenue || 0);
  return headed("Tech leaderboard", top && `${top.name} brings in the most, ${money(top.revenue)}`, when);
}

export function duesHead(trend) {
  const growth = trend?.avg_growth_pct;
  const say = growth === 0 ? "Monthly dues are holding level" : `Monthly dues ${growth > 0 ? "grow" : "shrink"} ${Math.abs(growth)}% a month on average`;
  return red(headed("Monthly dues trend", growth != null && say, "last 12 months"), growth < 0);
}

// The month picked in the card.
export function duesMovementHead(month) {
  const net = Math.round(month?.net);
  const about = month?.degraded ? "about " : "";
  const say = net === 0 ? `Dues are level in ${month?.label}` : `Dues are ${net > 0 ? "up" : "down"} ${about}${money(Math.abs(net))} a month in ${month?.label}`;
  return red(headed("Monthly dues movement", Number.isFinite(net) && say, "last 6 months", month?.inProgress && "in progress"), net < 0);
}

// Of everyone who joined in these months, who is still here. A month's last share is today's, except this month's own,
// which is 100% whoever has left (server/services/retention-cohort.js), so it is not counted.
export function cohortHead(feed) {
  const cohorts = (feed?.cohorts || []).filter((c) => c.size > 0 && c.retention?.length > 1);
  const joined = sum(cohorts, (c) => c.size);
  const kept = sum(cohorts, (c) => (c.size * c.retention.at(-1)) / 100);
  return headed("Retention by cohort", joined >= ENOUGH && `${pct(kept, joined)}% of the customers who joined before this month are still active`, "% of each signup month still active", "last 12 months");
}

export function billingHead(billing) {
  const plans = billing?.recurring_plans;
  const facts = billing && [`${fmtInt(billing.total_billable)} billable`, `${fmtInt(billing.charged_this_month)} charged this month`];
  return headed("Billing health", plans?.total > 0 && `${pct(plans.autopay_chargeable, plans.total)}% of plans are on autopay, ${plans.autopay_chargeable} of ${plans.total}`, ...(facts || []));
}

const BAD_VOICEMAIL = 20; // percent of calls
const CALLS = ["aiHandled", "transferred", "humanAnswered", "voicemail"];

/** Calls that reached voicemail, of all the week's calls. Null when there were none or they could not be read. */
export function callsHead(calls, when) {
  const all = calls && !calls.error ? sum(CALLS, (key) => calls[key] || 0) : 0;
  if (!all) return null;
  const share = pct(calls.voicemail || 0, all);
  const by = [`${fmtInt(calls.aiHandled || 0)} AI`, `${fmtInt(calls.humanAnswered || 0)} staff`, calls.transferred > 0 && `${fmtInt(calls.transferred)} transferred`];
  const head = headed("Calls to voicemail", all >= ENOUGH && `${share}% of calls went to voicemail`, all < ENOUGH && `${share}%`, when, ...by);
  return { all, missed: calls.voicemail || 0, head: red(head, share >= BAD_VOICEMAIL) };
}

/** Bookings that needed nobody on staff. Null when there were none or they could not be read. */
export function bookingsHead(bookings, when) {
  const { ai = 0, customerSelfServe: self = 0, staff = 0, aiPendingReview: waiting = 0, share, error } = bookings || {};
  if (!bookings || error || share == null) return null;
  const shown = Math.round(Number(share) * 100);
  const by = [`${fmtInt(ai)} AI`, `${fmtInt(self)} self`, waiting > 0 && `${fmtInt(waiting)} pending`];
  return { alone: ai + self, staff, head: headed("Booked without staff", ai + self + staff >= ENOUGH && `${shown}% of bookings came in without staff`, ai + self + staff < ENOUGH && `${shown}%`, when, ...by) };
}

const PACE = [["revenue", "revenue", "is"], ["servicesCompleted", "visits", "are"], ["newCustomers", "new customers", "are"]];
const inWords = (names) => names.join(", ").replace(/, ([^,]*)$/, " and $1");
const big = (words) => words[0].toUpperCase() + words.slice(1);

// What is ahead and what is behind, by the sign of each change.
export function paceHead({ deltas = {} } = {}) {
  const say = [[(d) => d > 0, "ahead of"], [(d) => d < 0, "behind"]].map(([side, words]) => {
    const names = PACE.filter(([key]) => deltas[key] != null && side(deltas[key]));
    return names.length > 0 && { who: inWords(names.map(([, name]) => name)), is: names.length > 1 ? "are" : names[0][2], words };
  }).filter(Boolean).map(({ who, is, words }, i) => `${who} ${is} ${words}${i ? "" : " last month"}`).join(", ");
  return headed("This month vs same days last month", say && big(say));
}

export function workdayHead({ leads, booked }, when) {
  return headed("Leads won", leads >= ENOUGH && `${fmtInt(booked)} of ${fmtInt(leads)} leads are won`, when);
}

/** `change` is heroChange() in owner-scorecard.js; `facts` are the figure and what it counts. */
export function recurringHead(change, ...facts) {
  return red(headed("Recurring revenue", change && `Recurring revenue is ${change.text}`, ...facts), change?.tone === "bad");
}

export function worthHead({ blendedLtv, blendedCac }) {
  return headed("LTV and cost to win one", `A plan customer is worth ${money(blendedLtv)} in the first year and costs ${money(blendedCac)} to win`, "last 90 days");
}

export function secondServiceHead(rows) {
  const top = leader(rows, (r) => r.count);
  return headed("How the second service came in", top && `${top.label} is how most second services came in, ${top.count} of ${sum(rows, (r) => r.count)}`);
}
