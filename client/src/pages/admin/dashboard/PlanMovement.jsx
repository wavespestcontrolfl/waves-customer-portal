// admin-ui-standard: v1
import { Badge, Tab, TabList, Tabs, UiSurface, cn } from "../../../components/ui";
import { BarRow, EmptyState, fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";

// What moved recurring revenue in one month: a row of tabs picks the month (newest first), one bar per movement, then the
// net. The card holds the picked `month`, for its headline. `rowsOf(month)` returns [{ label, amount, count, color, total }]; `footerOf(month)` goes under the net.
function signed(amount) {
  if (!amount) return fmtMoney(0);
  return `${amount < 0 ? "−" : "+"}${fmtMoney(Math.abs(amount))}`;
}

export default function PlanMovement({ months = [], month, onMonth, rowsOf, footerOf }) {
  if (!month) return <EmptyState>No recurring-plan movement yet</EmptyState>;
  const rows = rowsOf(month);
  const largest = Math.max(...rows.map((row) => Math.abs(row.amount)), 1);
  return (
    <UiSurface>
      <Tabs value={month.month} onValueChange={onMonth} variant="section" className="mb-3">
        <TabList scrollable aria-label="Month">
          {[...months].reverse().map((m) => <Tab key={m.month} value={m.month}>{m.label}</Tab>)}
        </TabList>
      </Tabs>
      {month.inProgress && <Badge tone="neutral" className="mb-3">in progress</Badge>}
      <ul className="m-0 list-none space-y-3 p-0">
        {rows.map((row) => (
          <BarRow
            as="li"
            key={row.label}
            label={row.count > 0 ? `${row.label} (${fmtInt(row.count)})` : row.label}
            value={<span className="font-medium text-zinc-900">{row.total ? fmtMoney(row.amount) : signed(row.amount)}</span>}
            share={(Math.abs(row.amount) / largest) * 100}
            color={row.color}
          />
        ))}
      </ul>
      <div className="mt-3 flex items-baseline justify-between gap-3 border-0 border-t border-solid border-[var(--border-default)] pt-3 text-14">
        <span className="font-medium text-ink-secondary">Net</span>
        <span className={cn("u-nums font-medium", month.net < 0 ? "text-alert-fg" : "text-zinc-900")}>{signed(month.net)}</span>
      </div>
      {footerOf?.(month)}
    </UiSurface>
  );
}
