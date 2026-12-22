// admin-ui-standard: v1
import { cn } from '../ui';
import { workLabel } from './scheduleTotals';

function Total({ value, children, className }) {
  return <span className={className}><span className="u-nums font-medium text-zinc-900">{value}</span> {children}</span>;
}

// The visible range's totals. One card on desktop; on a phone the same numbers
// wrap onto short lines. Revenue shows to the office only.
export default function ScheduleTotals({ range, finishTime, showRevenue, className }) {
  const divided = 'md:pl-3 md:border-l-hairline md:border-zinc-200';
  return (
    <div role="group" aria-label="Schedule totals" className={cn('flex justify-center', className)}>
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-14 text-ink-secondary md:gap-3 md:rounded-sm md:border-hairline md:border-zinc-200 md:bg-white md:px-3 md:py-2">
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
