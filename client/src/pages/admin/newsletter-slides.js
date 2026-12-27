// admin-ui-standard: v1
// The cards of the Dashboard tab in Newsletter, from GET /admin/newsletter/charts. Pure: no React, no fetches.
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { ENOUGH, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

const percent = (rate) => Math.round(rate * 100);
const count = (n) => n.toLocaleString("en-US");

// A week or month with no newsletter to judge has no point.
function opens(feed) {
  const buckets = feed.buckets.filter((b) => b.openRate != null);
  if (!buckets.length) return { say: "No newsletter to judge yet" };
  const [first, last] = [percent(buckets[0].openRate), percent(buckets.at(-1).openRate)];
  const change = last === first ? "" : `, ${last > first ? "up" : "down"} from ${first}%`;
  return {
    say: `${last}% open the newsletter${change}`, unfinished: feed.unfinished && buckets.length > 1 && buckets.at(-1) === feed.buckets.at(-1),
    line: buckets.map((b) => ({ ...timeOf(b, feed), amount: percent(b.openRate), value: `${percent(b.openRate)}% opened, ${b.sends} sent`, text: `${percent(b.openRate)}%` })),
  };
}

const NAMED = [["active", "Active"], ["pending", "Pending"], ["unsubscribed", "Unsubscribed"]];
// By the state each address was saved with. A send also leaves out people who opted out elsewhere, so this is not who gets it.
function subscribers({ subscribers: people }) {
  const active = people.active || 0;
  const other = sum(Object.entries(people), ([status, n]) => (NAMED.some(([key]) => key === status) ? 0 : n));
  const rows = [...NAMED.map(([key, label]) => [key, label, people[key] || 0]), ...(other ? [["other", "Other", other]] : [])];
  const all = sum(rows, ([, , n]) => n);
  const words = all >= ENOUGH ? `${pct(active, all)}% of subscribers are active, ${count(active)} of ${count(all)}` : `${count(active)} active subscriber${active === 1 ? "" : "s"}`;
  return {
    say: active ? words : "No active subscribers yet",
    rows: rows.map(([key, label, n]) => row(key, label, n, key === "active" ? CHART_BAR : CHART_BAR_SOFT, count(n))),
  };
}

/** The two cards. A feed not read yet, or not readable, says so on each. */
export const newsletterSlides = ({ value, error }) => [["Opens", opens], ["Subscribers", subscribers]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
