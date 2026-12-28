// admin-ui-standard: v1
// The words over the Margins charts and the warnings on its rows. Fixed rules, filled with the screen's own numbers. Pure.
import { ENOUGH, longMonth, row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";

export const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
export const plural = (n, noun) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
const inside = (name) => name.charAt(0).toLowerCase() + name.slice(1);

/** A service whose margin can be judged: enough visits, and under a third of them list no products. */
export const sure = ({ visits, noProducts }) => visits >= ENOUGH && noProducts * 3 < visits;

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

/** What makes a row's margin less sure than it looks. `alert` when what is missing is a large part of it. */
export function warnings({ visits, noProducts, noTime }) {
  if (!visits) return [{ text: "No data yet" }];
  const missing = (n, text) => n > 0 && { text: `${n} of ${plural(visits, "visit")} ${text}`, alert: n * 3 >= visits };
  return [
    visits < ENOUGH && { text: "Too few visits to judge" },
    missing(noProducts, "list no products"),
    missing(noTime, "have no time"),
  ].filter(Boolean);
}
