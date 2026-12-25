// admin-ui-standard: v1
// Scoreboard, Reviews: how many count this month. Their amounts are under Earnings.
import SheetRows, { OpenRow, RowCard } from '../../../components/protocols/SheetRows';

export default function Reviews({ board }) {
  const { countedCount, paidCount, monthlyCapCount } = board.reviews;
  const waiting = countedCount - paidCount;
  return (
    <div className="lg:max-w-2xl">
      <RowCard title={board.isCurrentMonth ? 'This month' : board.monthLabel} className="mb-5">
        <OpenRow name="Verified reviews" value={String(countedCount)} />
        {paidCount > 0 && <OpenRow name="Paid" value={String(paidCount)} />}
        {waiting > 0 && <OpenRow name="Awaiting pay" value={String(waiting)} />}
      </RowCard>
      <SheetRows title="How reviews count" lines={[
        'Waves credits verified Google reviews once per customer. The review must match a visit or review request within 60 days.',
        `${monthlyCapCount ? `Monthly cap of ${monthlyCapCount}.` : 'No monthly cap.'} Waves pays review bonuses through payroll. Reviews do not affect your quality score.`,
      ]} />
    </div>
  );
}
