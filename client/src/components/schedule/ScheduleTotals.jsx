// admin-ui-standard: v1
import { fmtMoney } from '../../lib/money';
import { useFinishTime } from './dayFacts';
import { workLabel } from './rangeTotals';

function Total({ value, children, className }) {
  return <span className={className}><span className="u-nums font-medium text-zinc-900">{value}</span> {children}</span>;
}

// The visible range's totals. Revenue shows to the office only. Until they are `known`, `keepRoom` leaves their line empty.
export default function ScheduleTotals({ known, keepRoom, range, today, showRevenue }) {
  const finishTime = useFinishTime({ range, today });
  if (!known) return keepRoom ? <div aria-hidden className="mb-3 text-14">&nbsp;</div> : null;
  const divided = 'pl-3 border-l-hairline border-zinc-200';
  return (
    <div role="group" aria-label="Schedule totals" className="mb-3">
      <div className="flex flex-wrap items-center gap-3 text-14 text-ink-secondary">
        <Total value={range.totalCount}>services</Total>
        <Total value={range.completedCount}>done</Total>
        <Total value={range.remainingCount}>left</Total>
        <span className={divided}>{workLabel(range.totalMin)}</span>
        {finishTime && <span>ETA <span className="u-nums font-medium text-zinc-900">{finishTime}</span></span>}
        {showRevenue && <Total value={fmtMoney(range.revenue)} className={divided}>revenue</Total>}
      </div>
    </div>
  );
}
