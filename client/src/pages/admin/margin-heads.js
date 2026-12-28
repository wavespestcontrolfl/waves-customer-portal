// admin-ui-standard: v1
// The words over the Margins charts and the warnings on its rows. Fixed rules, filled with the screen's own numbers. Pure.
import { ENOUGH, longMonth, row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";

export const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
export const plural = (n, noun) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
const inside = (name) => name.charAt(0).toLowerCase() + name.slice(1);

/** A service whose margin can be judged: enough visits, and under a third of them with no product cost or no time. */
export const sure = ({ visits, noProducts, noTime }) => visits >= ENOUGH && Math.max(noProducts, noTime) * 3 < visits;

/** What each service keeps for an hour of work and driving, most first. A service that cannot be judged is not ranked. */
export function perHour(services, buyerRate) {
  const ranked = services.filter((s) => sure(s) && s.buyer?.keptPerHour != null).sort((a, b) => b.buyer.keptPerHour - a.buyer.keptPerHour);
  if (ranked.length < 2) return null;
  const [top, low] = [ranked[0], ranked.at(-1)];
  return {
    say: `${top.name} keeps ${money(top.buyer.keptPerHour)} an hour, ${inside(low.name)} ${money(low.buyer.keptPerHour)}`,
    sub: `Buyer, at ${money(buyerRate)} an hour, before office bills`,
    rows: ranked.map((s, i) => row(s.key, s.name, Math.max(0, s.buyer.keptPerHour), i === 0 ? CHART_BAR : CHART_BAR_SOFT, money(s.buyer.keptPerHour))),
  };
}

/** What the office bills took out of what one month's visits kept. */
export function afterOffice({ month, bills, buyer }) {
  if (!buyer) return null;
  const name = longMonth(`${month}-01`);
  const short = buyer.after < 0;
  return {
    say: short ? `${name} was ${money(-buyer.after)} short after office bills` : `${name} kept ${money(buyer.after)} after office bills`,
    sub: "Buyer, last closed month",
    bad: short,
    rows: [
      row("kept", "Kept by the visits", Math.max(0, buyer.kept), CHART_BAR, money(buyer.kept)),
      row("bills", "Office bills", bills, CHART_BAR_SOFT, money(bills)),
      row("after", "Left", Math.max(0, buyer.after), CHART_BAR, money(buyer.after)),
    ],
  };
}

export const tooFew = ({ visits }) => visits < ENOUGH;

/** The one problem worth a line on a closed row, the larger of the two. `alert` when it touches a third or more of the visits. */
export function problem({ visits, noProducts, noTime }) {
  const [n, what] = noProducts >= noTime ? [noProducts, "products"] : [noTime, "time"];
  return visits > 0 && n > 0 ? { text: `${n} of ${visits} without ${what}`, alert: n * 3 >= visits } : null;
}

/** The buyer margin month by month. A month with too few visits says nothing, so it is left out. */
export function byMonth(months) {
  const points = months.filter((m) => !tooFew(m) && m.buyer?.marginPct != null).map((m) => {
    const name = longMonth(`${m.month}-01`);
    return { key: m.month, name, label: name.slice(0, 3), value: m.buyer.marginPct, text: `${Math.round(m.buyer.marginPct)}%` };
  });
  if (points.length < 2) return null;
  const [first, last] = [points[0], points.at(-1)];
  return { say: `${last.name} made ${last.text}, ${first.name} ${first.text}`, sub: "Buyer margin by month", points };
}

/** A product's name up to its fertilizer grade, without the analysis that follows or a note in brackets. The grade never breaks over two lines. */
export const shortProduct = (name) => name.replace(/\b(\d+)-(\d+)-(\d+)\b.*$/, "$1\u2011$2\u2011$3").replace(/\s*\([^)]*\)\s*$/, "");
