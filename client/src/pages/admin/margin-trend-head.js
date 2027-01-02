// admin-ui-standard: v1
// The sentence over the margin chart. Fixed rules, filled with the chart's own numbers. Pure.
import { longMonth } from "../../components/dashboard/slide-parts";

/** Points over (or, below zero, under) the target, from the two percents as they are shown. Null for a month with no figure. */
export const gapOf = ({ margin, target }) => (margin == null ? null : Math.round(margin) - Math.round(target));

const points = (gap) => `${Math.abs(gap)} point${Math.abs(gap) === 1 ? "" : "s"}`;
const side = (gap) => (gap < 0 ? "below" : "above");

/** Where the last month stands, and the month it is furthest from: the best when it fell more than it rose, else the worst. */
export function trendHead({ name, months }) {
  const known = months.filter((month) => gapOf(month) != null);
  const last = known.at(-1);
  const now = gapOf(last);
  const [worst, best] = [Math.min, Math.max].map((pick) => known.findLast((month) => gapOf(month) === pick(...known.map(gapOf))));
  const stands = `${name} ${name.endsWith("services") ? "were" : "was"} ${now === 0 ? "on target" : `${points(now)} ${side(now)} target`} in ${longMonth(`${last.month}-01`)}`;
  const falling = now - gapOf(worst) < gapOf(best) - now;
  const other = falling ? best : worst;
  const was = gapOf(other);
  if (was === now) return stands;
  const place = was === 0 ? "on target" : `${Math.abs(was)} ${side(was)}`;
  return `${stands}, ${falling ? "down" : "up"} from ${place} in ${longMonth(`${other.month}-01`)}`;
}
