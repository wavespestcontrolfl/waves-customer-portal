// admin-ui-standard: v1
// The headline over each chart of the Costs screen: the point, in one sentence written from the chart's own numbers, with
// the chart's name in the gray line. Too little to say keeps the name as the title.
import { leader } from "../../components/dashboard/slide-parts";
import { formatETDateOnly } from "../../lib/timezone";

export const dollars = (n) => `${n < 0 ? "−" : ""}$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
const longMonth = (month) => formatETDateOnly(`${month}-01`, { month: "long" });
// Whole dollars first, so the sentence adds up to the rows under it.
const total = (lines) => lines.reduce((sum, line) => sum + Math.round(line.amount), 0);
const headed = (name, say) => (say ? { title: say, sub: name } : { title: name });

export function costsHead({ lines, month, running }) {
  const top = leader(lines, (line) => line.amount);
  const when = `${running ? "so far " : ""}in ${longMonth(month)}`;
  return headed("Costs", top && `${top.label} cost the most, ${dollars(top.amount)} of ${dollars(total(lines))} ${when}`);
}

/** The last finished month against the highest finished one. */
export function softwareHead(months) {
  const finished = months.slice(0, -1);
  const last = finished.at(-1);
  const top = leader(finished, (m) => m.amount);
  if (!top) return headed("Software and AI");
  if (top === last) return headed("Software and AI, last 12 months", `Software and AI cost the most yet in ${longMonth(last.month)}, ${dollars(last.amount)}`);
  const less = Math.round((1 - last.amount / top.amount) * 100);
  return headed("Software and AI, last 12 months", `Software and AI cost ${less}% less in ${longMonth(last.month)} than in ${longMonth(top.month)}`);
}

export function leftOutHead({ leftOut }) {
  return headed("Not in EBITDA", `${dollars(total(leftOut))} of home costs and interest is not counted as a business cost`);
}
