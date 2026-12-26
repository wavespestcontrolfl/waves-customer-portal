// admin-ui-standard: v1
// The cards of the Dashboard tab in Services, from GET /admin/services/charts. Pure: no React, no fetches.
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { change, pct, row, timeOf } from "../../components/dashboard/slide-parts";
import { blankSlide, money } from "./dashboard/key-numbers";
import { sum } from "./dashboard/money-cards";

const ENOUGH_VISITS = 5; // fewer cannot judge a service or a ZIP
const sentence = (line) => line[0] + line.slice(1).toLowerCase().replace("&", "and");

// Only visits with a cost on file have a margin. A service that costs more than it earns is red.
function margin({ lines }) {
  const known = lines.filter((l) => l.margin !== null).sort((a, b) => b.margin - a.margin);
  if (!known.length) return { say: "No visits with a cost yet" };
  const best = known.find((l) => l.costed >= ENOUGH_VISITS);
  const color = (l) => (l === best ? CHART_BAR : CHART_BAR_SOFT);
  return {
    say: best && best.margin > 0 ? `${sentence(best.line)} keeps the most of each dollar` : "Too few visits to name the best one", whole: 100,
    rows: known.map((l) => row(l.line, sentence(l.line), Math.max(0, l.margin), l.margin < 0 ? CHART_ALERT : color(l), `${l.margin < 0 ? "−" : ""}${Math.abs(Math.round(l.margin))}%`)),
  };
}

function revenue({ lines }) {
  const paid = lines.filter((l) => l.revenue > 0);
  if (!paid.length) return { say: "No visits done yet" };
  const share = pct(paid[0].revenue, sum(paid, (l) => l.revenue));
  return {
    say: `${sentence(paid[0].line)} brings in ${share}% of the money`,
    rows: paid.map((l, i) => row(l.line, sentence(l.line), l.revenue, i ? CHART_BAR_SOFT : CHART_BAR, money(l.revenue))),
  };
}

function moreThanOne({ more: { months } }) {
  const known = months.filter((m) => m.customers > 0);
  if (!known.length) return { say: "No customers counted yet" };
  const share = (m) => pct(m.withMore, m.customers);
  const [first, last] = [known[0], known.at(-1)];
  return {
    say: `${share(last)}% of customers have 2 or more services${first === last ? "" : change(share(first), share(last), (n) => `${n}%`)}`,
    line: known.map((m) => {
      const time = timeOf({ start: m.month }, { unit: "month" });
      return { ...time, name: m.today ? "Today" : time.name, amount: share(m), value: `${m.withMore} of ${m.customers} customers`, text: `${share(m)}%` };
    }),
  };
}

const NOT_A_ZIP = { "No ZIP": "No ZIP on file", Other: "All other ZIPs" };

// A ZIP with a cancel and no visit has no money to rank.
function areas({ zips: all }) {
  const zips = all.filter((z) => z.visits > 0 || z.profit !== 0);
  if (!zips.length) return { say: "No visits done yet" };
  const best = zips.filter((z) => !NOT_A_ZIP[z.zip] && z.visits >= ENOUGH_VISITS && z.profit > 0).sort((a, b) => b.profit - a.profit)[0];
  const ranked = [...zips].sort((a, b) => Boolean(NOT_A_ZIP[a.zip]) - Boolean(NOT_A_ZIP[b.zip]) || b.profit - a.profit);
  const color = (z) => (z === best ? CHART_BAR : CHART_BAR_SOFT);
  return {
    say: best ? `ZIP ${best.zip} makes the most profit` : "Too few visits to name the best ZIP",
    rows: ranked.map((z) => row(z.zip, NOT_A_ZIP[z.zip] || z.zip, Math.max(0, z.profit), z.profit < 0 ? CHART_ALERT : color(z), money(z.profit))),
  };
}

/** The four cards. A feed not read yet, or not readable, says so on each. */
export const serviceSlides = ({ value, error }) => [["Margin", margin], ["Revenue", revenue], ["More than one", moreThanOne], ["Areas", areas]]
  .map(([name, build]) => (value ? { name, ...build(value) } : blankSlide(name, value, error)));
