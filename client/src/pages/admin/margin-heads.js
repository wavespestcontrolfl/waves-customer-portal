// admin-ui-standard: v1
// The words over the Margins charts and the warnings on its rows. Fixed rules, filled with the screen's own numbers. Pure.
import { longMonth, row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";

export const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
export const plural = (n, noun) => `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

export const PLENTY = 30; // under this many visits a margin says that they are few, and leads no chart

/** A service whose margin can be judged: plenty of visits, and under a third of them with no product cost or no time. */
const sure = ({ visits, noProducts, noTime }) => visits >= PLENTY && Math.max(noProducts, noTime) * 3 < visits;

/** The services that keep the most points less than they should, largest gap first, by the Should and Made their rows show. One with few visits is not judged. */
export function underPlan(services) {
  const points = (basis) => Math.round(basis.marginPct);
  const short = services.filter(({ should, made }) => should && made?.marginPct != null && sure(made))
    .map((service) => ({ ...service, gap: points(service.should) - points(service.made) })).filter(({ gap }) => gap > 0).sort((a, b) => b.gap - a.gap).slice(0, 4);
  if (!short.length) return null;
  const [{ name, should, made }] = short;
  return {
    say: `${name} earns ${points(made)}% against a ${points(should)}% target`,
    sub: "Points below target",
    rows: short.map((service) => row(service.key, service.name, service.gap, CHART_BAR, String(service.gap))),
  };
}

/** What the office bills took out of what one month's visits kept. */
export function afterOffice({ month, bills, buyer }) {
  if (!buyer) return null;
  const name = longMonth(`${month}-01`);
  const short = buyer.after < 0;
  return {
    say: short ? `${name} lost ${money(-buyer.after)} after office overhead` : `${name} earned ${money(buyer.after)} after office overhead`,
    sub: "Buyer, last closed month",
    bad: short,
    rows: [
      row("kept", "Contribution profit", Math.max(0, buyer.kept), CHART_BAR, money(buyer.kept)),
      row("bills", "Office overhead", bills, CHART_BAR_SOFT, money(bills)),
      row("after", "After office overhead", Math.max(0, buyer.after), CHART_BAR, money(buyer.after)),
    ],
  };
}

/** The one problem worth a line on a closed row, the larger of the two. `alert` when it touches a third or more of the visits. */
export function problem({ visits, noProducts, noTime }) {
  const [n, what] = noProducts >= noTime ? [noProducts, "products"] : [noTime, "time"];
  return visits > 0 && n > 0 ? { text: `${n} of ${visits} without ${what}`, alert: n * 3 >= visits } : null;
}

/** A product's name up to its fertilizer grade, without the analysis that follows or a note in brackets. The grade never breaks over two lines. */
export const shortProduct = (name) => name.replace(/\b(\d+)-(\d+)-(\d+)\b.*$/, "$1\u2011$2\u2011$3").replace(/\s*\([^)]*\)\s*$/, "");

/** The same without its maker or the strength before the grade, for a line that names several. */
export const plannedProduct = (name) => shortProduct(name).replace(/^LESCO /, "").replace(/ [\d.]+%(?= \d+\u2011)/, "");

/** The shortest name staff know it by, for a line of a month's products: no kind of formulation, no use. */
export const monthProduct = (name) => plannedProduct(name).replace(/ T&O .*$/, "").replace(/( \d+)? WD?G$/, "");
