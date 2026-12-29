// admin-ui-standard: v1
// The charts on one campaign of the PPC Dashboard tab, from `each` in GET /admin/ads/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { pct, row } from "../../components/dashboard/slide-parts";
import { money } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";
import { spend } from "./ppc-slides";

const count = (n) => n.toLocaleString("en-US");
const many = (n, noun) => `${count(n)} ${noun}${n === 1 ? "" : "s"}`;
const oneIn = (part, whole) => Math.round(whole / part);

function spendSlide(feed, own) {
  const chart = spend({ ...feed, buckets: own.buckets });
  const known = own.buckets.every((b) => b.budget !== null);
  const budget = sum(own.buckets, (b) => b.budget);
  if (!own.spend || !known || !budget) return chart;
  return { ...chart, say: `You used ${pct(own.spend, budget)}% of your budget, ${money(own.spend)} of ${money(budget)}` };
}

function clicksWords({ shown, clicks }) {
  if (!clicks) return `Your ad showed ${many(shown, "time")} and nobody clicked`;
  const one = oneIn(clicks, shown);
  return one > 1 ? `1 in ${one} times your ad showed, someone clicked` : "Almost every time your ad showed, someone clicked";
}
function clicks(own) {
  if (!own.shown) return { say: "Your ad has not shown in this time" };
  const step = (label, n, color) => row(label, label, n, color, `${count(n)} (${pct(n, own.shown)}%)`);
  return { say: clicksWords(own), rows: [row("Showed", "Showed", own.shown, CHART_BAR_SOFT, count(own.shown)), step("Clicked", own.clicks, CHART_BAR), step("Became a lead", own.leads, CHART_BAR_SOFT)] };
}

// The sync keeps the last 30 days of searches, whatever time is picked, so the headline says so. Google leaves out rare ones.
function searches({ searches: list }) {
  if (!list) return { say: "The searches from Google are out of date" };
  const all = sum(list, (s) => s.spend);
  if (!all) return { say: "No searches cost you money in the last 30 days" };
  const [own, top] = [list.find((s) => s.own), list.find((s) => !s.own && !s.rest)];
  const ownShare = pct(own?.spend || 0, all);
  const main = ownShare >= 50 || !top ? own : top;
  const point = main === own ? `${ownShare}% of search money went to your own name` : `"${top.term}" cost the most, ${money(top.spend)}`;
  return {
    say: `In the last 30 days, ${main ? point : `searches cost ${money(all)}`}`,
    rows: list.map((s) => row(s.term, s.term, s.spend, s === main ? CHART_BAR : CHART_BAR_SOFT, `${money(s.spend)}, ${many(s.clicks, "click")}`)),
  };
}

function missed({ missed: found }) {
  if (!found) return { say: "Google has not said how often your ad was missed" };
  const { shown, budget, rank } = found;
  const lost = budget + rank;
  const why = budget > rank ? "budget" : "ranking";
  const part = (label, n, color) => row(label, label, n, color, `${Math.round(n * 100)}%`);
  return {
    say: Math.round(lost * 100) ? `Your ad missed ${Math.round(lost * 100)}% of searches${budget === rank ? "" : `, mostly because of ${why}`}` : "Your ad showed on every search it could",
    whole: 1, rows: [part("Showed", shown, CHART_BAR_SOFT), part("Missed, budget ran out", budget, why === "budget" ? CHART_BAR : CHART_BAR_SOFT), part("Missed, ranked too low", rank, why === "ranking" ? CHART_BAR : CHART_BAR_SOFT)],
  };
}

const LEAD_TYPES = [["calls", "call"], ["messages", "message"], ["bookings", "booking"]];
function googleLeads({ google, booked }) {
  if (!google) return { say: "Google's leads could not be told apart by campaign" };
  if (!google.total) return { say: "No leads from Google in this time" };
  const types = LEAD_TYPES.filter(([type]) => google[type]).map(([type, noun]) => many(google[type], noun)).join(", ");
  return {
    say: `Google charged you for ${count(google.charged)} of ${many(google.total, "lead")}`, note: types,
    rows: [row("Leads", "Leads", google.total, CHART_BAR_SOFT, count(google.total)), row("Charged", "Charged", google.charged, CHART_BAR, count(google.charged)), row("Booked", "Booked", booked, CHART_BAR_SOFT, count(booked))],
  };
}

function soldWords(all, recurring) {
  if (all === 1) return recurring ? "Your one ad customer bought recurring service" : "Your one ad customer bought one-time work";
  if (!recurring) return `All ${count(all)} ad customers bought one-time work`;
  return recurring === all ? `All ${count(all)} ad customers bought recurring service` : `${count(recurring)} of ${count(all)} ad customers bought recurring service`;
}
function sold({ sold: list }) {
  const all = sum(list, (s) => s.customers);
  if (!all) return { say: "No one from this ad has bought yet" };
  return {
    say: soldWords(all, sum(list.filter((s) => s.recurring), (s) => s.customers)),
    rows: list.map((s) => row(s.name, s.name, s.customers, s.recurring ? CHART_BAR : CHART_BAR_SOFT, count(s.customers))),
  };
}

// Google mixes Performance Max calls into the Local Services leads, so what that spend alone brought in is not known.
function collected({ spend: spent, collected: paid, known }) {
  if (!spent && !paid) return { say: "Nothing spent or collected yet" };
  const rows = [row("Spent", "Spent", spent, CHART_BAR_SOFT, money(spent)), row("Collected", "Collected", paid, CHART_BAR, money(paid))];
  if (!paid) return { say: `Nothing collected yet from ${money(spent)} in ads`, rows };
  return { say: spent && known ? `Each $1 spent brought in $${(paid / spent).toFixed(2)}` : `${money(paid)} collected`, rows };
}

// Only a Search campaign has `searches` in its feed.
function tabs(own, platform) {
  if (platform === "google_lsa") return [["Leads", googleLeads]];
  return [["Clicks", clicks], ...("searches" in own ? [["Searches", searches], ["Missed", missed]] : [])];
}

/** A campaign's charts: Spend first, Money last, and between them what its kind of ad can tell. */
export function campaignSlides(feed, { id, platform }) {
  const own = feed?.each?.[id];
  if (!own) return null;
  return [["Spend", () => spendSlide(feed, own)], ...tabs(own, platform), ["Sold", sold], ["Money", collected]]
    .map(([name, build]) => ({ name, ...build(own) }));
}
