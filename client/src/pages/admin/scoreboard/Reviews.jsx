// admin-ui-standard: v1
// Scoreboard, Reviews: how many count this month. Their amounts are under Earnings.
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';

export default function Reviews({ board }) {
  const { countedCount, paidCount, monthlyCapCount } = board.reviews;
  const waiting = countedCount - paidCount;
  return (
    <div className="lg:max-w-2xl">
      <RowCard title={board.isCurrentMonth ? 'This month' : board.monthLabel}>
        <OpenRow name="Verified reviews" value={String(countedCount)} />
        {paidCount > 0 && <OpenRow name="Paid" value={String(paidCount)} />}
        {waiting > 0 && <OpenRow name="Awaiting pay" value={String(waiting)} />}
        {monthlyCapCount && <OpenRow name="Monthly cap" value={String(monthlyCapCount)} />}
      </RowCard>
    </div>
  );
}
