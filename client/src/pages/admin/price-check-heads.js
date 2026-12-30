// admin-ui-standard: v1
// The words over the Price check charts. Fixed rules, filled with the screen's own numbers. Pure.
import { ENOUGH, pct, row } from "../../components/dashboard/slide-parts";
import { CHART_BAR, CHART_BAR_SOFT } from "../../components/dashboard/chartPrimitives";
import { plural } from "./margin-heads";

export const nameOf = ({ name, per }) => (per === "once" ? `${name}, one time` : name);
export const wins = ({ won, of }) => `${pct(won, of)}%`;
const enough = ({ usual, dearer }) => Math.min(usual.of, dearer.of) >= ENOUGH;
const share = ({ won, of }) => won / of;

/** The service whose higher prices lose the most sales, against its other estimates. */
export function costOfHigherPrices(services) {
  const [most] = services.filter(enough).sort((a, b) => (share(b.usual) - share(b.dearer)) - (share(a.usual) - share(a.dearer)));
  if (!most) return null;
  const { usual, dearer } = most;
  const less = pct(dearer.won, dearer.of) < pct(usual.won, usual.of);
  return {
    say: less ? `${nameOf(most)} wins ${wins(dearer)} at higher prices, ${wins(usual)} at lower ones` : "Higher prices did not lose sales in any service",
    sub: less ? "Homes of the same size, 12 months" : `${nameOf(most)}, homes of the same size, 12 months`,
    max: 100,
    rows: [
      row("dearer", "Higher prices", pct(dearer.won, dearer.of), CHART_BAR, `${wins(dearer)}, ${dearer.won} of ${dearer.of}`),
      row("usual", "Middle price or less", pct(usual.won, usual.of), CHART_BAR_SOFT, `${wins(usual)}, ${usual.won} of ${usual.of}`),
    ],
  };
}

/** Estimates opened five times or more that still did not sell, by service. */
export function openedAndLost(services) {
  const rows = services.filter((one) => one.openedALot > 0).sort((a, b) => b.openedALot - a.openedALot);
  const all = rows.reduce((sum, one) => sum + one.openedALot, 0);
  if (all < ENOUGH) return null;
  return {
    say: `${plural(all, "lost estimate")} had been opened 5 times or more`,
    sub: "By service, 12 months",
    rows: rows.map((one, i) => row(one.key, nameOf(one), one.openedALot, i === 0 ? CHART_BAR : CHART_BAR_SOFT)),
  };
}
