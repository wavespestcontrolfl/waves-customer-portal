// admin-ui-standard: v1
import { workLabel } from './rangeTotals';

function Total({ value, children, className }) {
  return <span className={className}><span className="u-nums font-medium text-zinc-900">{value}</span> {children}</span>;
}

// The visible range's totals. Revenue shows to the office only.
export default function ScheduleTotals({ range, finishTime, showRevenue }) {
  const divided = 'pl-3 border-l-hairline border-zinc-200';
  return (
    <div role="group" aria-label="Schedule totals" className="flex justify-center mb-4">
      <div className="flex flex-wrap items-center justify-center gap-3 rounded-sm bg-white px-3 py-2 text-14 text-ink-secondary">
        <Total value={range.totalCount}>services</Total>
        <Total value={range.completedCount}>done</Total>
        <Total value={range.remainingCount}>left</Total>
        <span className={divided}>{workLabel(range.totalMin)}</span>
        {finishTime && <span>ETA <span className="u-nums font-medium text-zinc-900">{finishTime}</span></span>}
        {showRevenue && <Total value={`$${range.revenue.toLocaleString()}`} className={divided}>revenue</Total>}
      </div>
    </div>
  );
}
