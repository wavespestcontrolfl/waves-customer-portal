// admin-ui-standard: v1
// The cards at the top of the PPC Dashboard tab, from GET /admin/ads/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { compact, sum } from "./dashboard/money-cards";

const PLATFORMS = { google_ads: "Google Ads", google_lsa: "Google LSA", facebook: "Facebook" };
const leadCount = (n) => `${n} lead${n === 1 ? "" : "s"}`;

function budgetWords(buckets, spent) {
  if (buckets.some((b) => b.budget === null)) return "";
  const left = Math.round(sum(buckets, (b) => b.budget) - spent);
  return left === 0 ? ", right on budget" : `, ${money(Math.abs(left))} ${left > 0 ? "under" : "over"} budget`;
}

// A week or month with a budget that could not be worked out shows its spend alone.
export function spend(feed) {
  const spent = sum(feed.buckets, (b) => b.spend);
  if (!spent) return { say: "Nothing spent yet" };
  const known = feed.buckets.some((b) => b.budget > 0);
  return {
    say: `You spent ${money(spent)}${budgetWords(feed.buckets, spent)}`,
    unfinished: feed.unfinished, legend: [["Spent", CHART_BAR], ...(known ? [["Budget", CHART_BAR_SOFT]] : [])],
    line: feed.buckets.map((b) => ({
      ...timeOf(b, feed), amount: b.spend, soft: b.budget, text: compact(b.spend),
      value: b.budget === null ? `${money(b.spend)}, budget not known` : `${money(b.spend)} of ${money(b.budget)}`,
    })),
  };
}

// Cheapest first, then what has no cost per lead: money with no leads yet, and leads whose cost is not known.
function costPerLead({ campaigns }) {
  if (!campaigns.length) return { say: "No ad spend or leads yet" };
  const priced = campaigns.filter((c) => c.costKnown && c.leads > 0 && c.spend > 0).map((c) => ({ ...c, cost: c.spend / c.leads })).sort((a, b) => a.cost - b.cost);
  const cheapest = priced.find((c) => c.leads >= ENOUGH);
  const nameOf = (c) => c.name || `${PLATFORMS[c.platform] || "Ads"}, campaign not known`;
  const others = campaigns.filter((c) => !priced.some(({ key }) => key === c.key)).sort((a, b) => b.leads - a.leads);
  return {
    say: cheapest ? `${nameOf(cheapest)} is the cheapest at ${money(cheapest.cost)} a lead` : "Too few leads to name the cheapest",
    rows: [
      ...priced.map((c) => row(c.key, nameOf(c), c.cost, c === cheapest ? CHART_BAR : CHART_BAR_SOFT, `${money(c.cost)}, ${leadCount(c.leads)}`)),
      ...others.map((c) => row(c.key, nameOf(c), 0, CHART_BAR_SOFT, c.leads ? leadCount(c.leads) : `${money(c.spend)}, no leads`)),
    ],
  };
}

function paidWords({ leads, paid }) {
  if (!paid) return "No ad lead has paid yet";
  const one = Math.round(leads / paid);
  return one > 1 ? `1 in ${one} ad leads becomes a paying customer` : `${pct(paid, leads)}% of ad leads become paying customers`;
}
function steps({ steps: { leads, booked, paid } }) {
  if (!leads) return { say: "No ad leads yet" };
  const step = (label, amount, color) => row(label, label, amount, color, `${amount} (${pct(amount, leads)}%)`);
  return { say: paidWords({ leads, paid }), rows: [row("Leads", "Leads", leads, CHART_BAR_SOFT), step("Booked", booked, CHART_BAR_SOFT), step("Paid", paid, CHART_BAR)] };
}

function services({ services: lines }) {
  const all = sum(lines, (s) => s.leads);
  if (!all) return { say: "No ad leads yet" };
  const [top] = lines;
  const share = pct(top.leads, all);
  return {
    say: `${top.name} is ${Math.abs(share - 50) <= 3 ? "half" : `${share}%`} of ad leads`,
    rows: lines.map((s) => row(s.name, s.name, s.leads, s === top ? CHART_BAR : CHART_BAR_SOFT, `${s.leads} (${pct(s.leads, all)}%)`)),
  };
}

/** The four cards. A feed not read yet, or not readable, says so on each. */
export const ppcSlides = ({ value, error }) => [["Spend", spend], ["Cost per lead", costPerLead], ["Steps", steps], ["Services", services]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
