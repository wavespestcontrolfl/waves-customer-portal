// admin-ui-standard: v1
import { BarRow, CHART_ALERT, CHART_BAR, CHART_BAR_SOFT, CHART_SUCCESS } from "../../../components/dashboard/chartPrimitives";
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
  const longest = Math.max(1, books.revenue, Math.abs(books.ebitda), ...named.map((line) => line.amount), rest);
  const bar = (key, label, amount, color, value) => (
    <BarRow as="li" key={key} label={label} thick share={(Math.abs(amount) / longest) * 100} color={color} value={<span className={amount < 0 && color === CHART_ALERT ? "font-medium text-alert-fg" : "font-medium text-zinc-900"}>{value}</span>} />
  );
  return (
    <UiSurface>
      {books.warning && <div className="mb-2 text-14 text-alert-fg">{books.warning}</div>}
      <ul className="m-0 list-none space-y-3 p-0">
        {bar("revenue", "Revenue", books.revenue, CHART_BAR, dollars(books.revenue))}
        {named.map((line) => bar(line.key, line.label, line.amount, CHART_BAR_SOFT, dollars(-line.amount)))}
        {rest !== 0 && bar("rest", "Other costs", rest, CHART_BAR_SOFT, dollars(-rest))}
        {bar("ebitda", "EBITDA", books.ebitda, books.ebitda < 0 ? CHART_ALERT : CHART_SUCCESS, dollars(books.ebitda))}
      </ul>
      <RowLink href="/admin/settings?tab=operating-costs" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>Costs</RowLink>
    </UiSurface>
  );
}
