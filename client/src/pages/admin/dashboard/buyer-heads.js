// admin-ui-standard: v1
// The headline over each Buyer view chart: the point, in one sentence from the chart's own numbers, with the chart's name
// and months in the gray line. Too little to say keeps the name as the title.
import { leader } from "../../../components/dashboard/slide-parts";
import { formatETDateOnly } from "../../../lib/timezone";
import { dollars } from "../bookCostHeads";

const headed = (name, months, say) => (say ? { title: say, sub: `${name}, ${months}` } : { title: name, sub: months });
export const lastMonths = (counted) => (counted < 12 ? `${counted} of the last 12 months` : "last 12 months");

export function afterPayHead({ ebitda, fieldPay, officePay, ownerPaidProfit, marginPct, monthsCounted }) {
  const months = lastMonths(monthsCounted);
  if (!(fieldPay + officePay > 0)) return headed("EBITDA", months, `EBITDA is ${dollars(ebitda)}, before any pay for you`);
  if (ownerPaidProfit < 0) return headed("EBITDA after your pay", months, `Your pay is ${dollars(-ownerPaidProfit)} more than the business makes`);
  return headed("EBITDA after your pay", months, `${dollars(ownerPaidProfit)} is left after your pay${marginPct == null ? "" : `, ${Math.round(marginPct)}% of revenue`}`);
}

export function revenueYearHead({ growthPct, monthsCounted }, series) {
  const top = leader(series, (month) => month.revenue);
  let say = top && `${formatETDateOnly(top.month, { month: "long" })} brought in the most, ${dollars(top.revenue)}`;
  if (growthPct != null) say = growthPct === 0 ? "Revenue is level with the year before" : `Revenue ${growthPct > 0 ? "grew" : "fell"} ${Math.abs(growthPct)}% in a year`;
  return headed("Revenue by month", lastMonths(monthsCounted), say);
}

export const keptHead = ({ pct }) => headed("Plan work kept", "last 12 months", `Plans from a year ago still bring in ${pct}% of their work`);
export const topHead = ({ pct }, monthsCounted) => headed("Biggest customers", lastMonths(monthsCounted), `The 10 biggest customers bring in ${pct}% of the money`);
