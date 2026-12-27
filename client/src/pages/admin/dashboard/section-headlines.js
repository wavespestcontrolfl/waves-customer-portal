// admin-ui-standard: v1
// The headline of each Overview report that is not a slider card: what it shows once it is read, with its name and time in
// the gray line. Pure: no React, no fetches. Too little to say, or nothing read yet, keeps the name as the title.
import { fmtInt } from "../../../components/dashboard/chartPrimitives";
import { ENOUGH, leader, pct } from "../../../components/dashboard/slide-parts";
import { formatETDate } from "../../../lib/timezone";
import { money } from "./key-numbers";
import { sum } from "./money-cards";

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
  return headed("Lead funnel", leads >= ENOUGH && `${pct(completed, leads)}% of leads are won, ${completed} of ${leads}`, when);
}

// With no overhead entered the bridge stops at what is left after job costs and marketing. Owner pay, interest and taxes are
// never in it (server/services/ebitda-bridge.js), so the words name the costs taken off.
function profitWords({ revenue, rows, overheadEntered, overheadBasis, ebitda, contribution }) {
  const left = overheadEntered ? ebitda : contribution;
  if (!rows?.length || !(revenue > 0 || left < 0)) return null;
  const overhead = overheadBasis === "pricing_defaults" ? "estimated overhead" : "overhead";
  const costs = overheadEntered ? `job costs, marketing and ${overhead}` : "job costs and marketing";
  if (left < 0) return `You are ${money(-left)} short after ${costs}`;
  return `${pct(left, revenue)}% of revenue is left after ${costs}`;
}
export function ebitdaHead(bridge) {
  const month = bridge?.period;
  return headed("Adjusted EBITDA bridge", bridge && profitWords(bridge), "this month", month && `${month.elapsedDays} of ${month.daysInMonth} days`);
}

export function techHead(techs, when) {
  const top = leader((techs || []).filter((tech) => !tech.unassigned), (tech) => tech.revenue || 0);
  return headed("Tech leaderboard", top && `${top.name} brings in the most, ${money(top.revenue)}`, when);
}

export function duesHead(trend) {
  const growth = trend?.avg_growth_pct;
  const say = growth === 0 ? "Monthly dues are holding level" : `Monthly dues ${growth > 0 ? "grow" : "shrink"} ${Math.abs(growth)}% a month on average`;
  return headed("Monthly dues trend", growth != null && say, "last 12 months");
}

// The month picked in the card.
export function duesMovementHead(month) {
  const net = Math.round(month?.net);
  const about = month?.degraded ? "about " : "";
  const say = net === 0 ? `Dues are level in ${month?.label}` : `Dues are ${net > 0 ? "up" : "down"} ${about}${money(Math.abs(net))} a month in ${month?.label}`;
  return headed("Monthly dues movement", Number.isFinite(net) && say, "last 6 months");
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

export function opsHead(feed, when) {
  const calls = feed?.aiCallShare;
  const all = calls && !calls.error ? sum(["aiHandled", "transferred", "humanAnswered", "voicemail"], (key) => calls[key] || 0) : 0;
  return headed("Weekly ops scoreboard", all >= ENOUGH && `${pct(calls.voicemail || 0, all)}% of calls went to voicemail`, when);
}

export function secondServiceHead(rows) {
  const top = leader(rows, (r) => r.count);
  return headed("How the second service came in", top && `${top.label} is how most second services came in, ${top.count} of ${sum(rows, (r) => r.count)}`);
}
