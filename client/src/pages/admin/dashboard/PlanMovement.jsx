// admin-ui-standard: v1
import { Tab, TabList, Tabs, UiSurface, cn } from "../../../components/ui";
import { EmptyState, fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { BarRows } from "../../../components/dashboard/exhibits";

// What moved recurring revenue in one month: a row of tabs picks the month (newest first), one bar per movement, then the
// net. The card holds the picked `month`, for its headline. `rowsOf(month)` returns [{ label, amount, count, color, total }]; `footerOf(month)` goes under the net.
function signed(amount) {
  if (!amount) return fmtMoney(0);
  return `${amount < 0 ? "−" : "+"}${fmtMoney(Math.abs(amount))}`;
}

export default function PlanMovement({ months = [], month, onMonth, rowsOf, footerOf }) {
  if (!month) return <EmptyState>No recurring-plan movement yet</EmptyState>;
  const rows = rowsOf(month);
  return (
    <UiSurface>
      <Tabs value={month.month} onValueChange={onMonth} variant="section" className="mb-3">
        <TabList scrollable aria-label="Month">
          {[...months].reverse().map((m) => <Tab key={m.month} value={m.month}>{m.label}</Tab>)}
        </TabList>
      </Tabs>
      <BarRows rows={rows.map((row) => ({
        key: row.label, color: row.color, amount: Math.abs(row.amount),
        label: row.count > 0 ? `${row.label} (${fmtInt(row.count)})` : row.label,
        value: row.total ? fmtMoney(row.amount) : signed(row.amount),
      }))} />
      <div className="mt-3 flex items-baseline justify-between gap-3 text-14">
        <span className="text-zinc-900">Net</span>
        <span className={cn("u-nums font-medium", month.net < 0 ? "text-alert-fg" : "text-zinc-900")}>{signed(month.net)}</span>
      </div>
      {footerOf?.(month)}
    </UiSurface>
  );
}
