// admin-ui-standard: v1
import { CHART_ALERT, CHART_BAR, CHART_BAR_SOFT } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";
import { UiSurface, buttonStyles } from "../../../components/ui";
import { dollars } from "../bookCostHeads";
import { RowLink } from "./RowLink";

const COST_LINES = 5; // the biggest costs by name; the rest are one line

// Costs count before the month's first revenue: that is a loss, not an empty report.
export const hasBooks = (books) => Boolean(books.revenue || books.lines?.length);

// From sales to EBITDA this month (/admin/dashboard/ebitda-bridge, server/services/book-costs.js). The Costs screen has the
// same lines, each with its charges.
export default function BookEbitda({ books }) {
  const named = books.lines.slice(0, COST_LINES);
  const rest = books.lines.slice(COST_LINES).reduce((sum, line) => sum + line.amount, 0);
  const bar = (key, label, amount, color, value) => ({ key, label, color, amount: Math.abs(amount), value: amount < 0 && color === CHART_ALERT ? <span className="text-alert-fg">{value}</span> : value });
  return (
    <UiSurface>
      {books.warning && <div className="mb-2 text-14 text-alert-fg">{books.warning}</div>}
      <BarRows rows={[
        bar("revenue", "Revenue", books.revenue, CHART_BAR, dollars(books.revenue)),
        ...named.map((line) => bar(line.key, line.label, line.amount, CHART_BAR_SOFT, dollars(-line.amount))),
        rest !== 0 && bar("rest", "Other costs", rest, CHART_BAR_SOFT, dollars(-rest)),
        bar("ebitda", "EBITDA", books.ebitda, books.ebitda < 0 ? CHART_ALERT : CHART_BAR, dollars(books.ebitda)),
      ].filter(Boolean)} />
      <RowLink href="/admin/settings?tab=operating-costs" className={buttonStyles({ density: "comfortable", className: "mt-4 w-full no-underline md:w-auto" })}>Costs</RowLink>
    </UiSurface>
  );
}
