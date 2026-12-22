// admin-ui-standard: v1
import { cn } from '../ui';

function Total({ value, children, className }) {
  return <span className={className}><span className="u-nums font-medium text-zinc-900">{value}</span> {children}</span>;
}

// The visible range's totals. One card on desktop; on a phone the same numbers
// wrap onto short lines. Revenue shows to the office only.
export default function ScheduleTotals({ total, done, left, minutes, finishTime, revenue, showRevenue, className }) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const divided = 'md:pl-3 md:border-l-hairline md:border-zinc-200';
  return (
    <div role="group" aria-label="Schedule totals" className={cn('flex justify-center', className)}>
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-14 text-ink-secondary md:gap-3 md:rounded-sm md:border-hairline md:border-zinc-200 md:bg-white md:px-3 md:py-2">
        <Total value={total}>services</Total>
        <Total value={done}>done</Total>
        <Total value={left}>left</Total>
        <span className={divided}>~{hours}h{rest > 0 ? ` ${rest}m` : ''} total</span>
        {finishTime && <span>ETA <span className="u-nums font-medium text-zinc-900">{finishTime}</span></span>}
        {showRevenue && <Total value={`$${revenue.toLocaleString()}`} className={divided}>revenue</Total>}
      </div>
    </div>
  );
}
