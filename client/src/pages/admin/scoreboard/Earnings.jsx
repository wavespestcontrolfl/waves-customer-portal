// admin-ui-standard: v1
// Scoreboard, Earnings: every amount is on the page when it opens.
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { centsToDollars, dayLabel } from '../../../components/payroll/payrollFormat';
import YearStatement from '../../../components/techRewards/YearStatement';
import { CARD } from './words';

const ENTRY_STATUS = { paid: 'Paid', offset_settled: 'Offset settled', refunded: 'Refund offset' };
const cents = (list) => list.map(([name, amount, note]) => <OpenRow key={name} name={name} note={note} value={centsToDollars(amount)} />);

// Gross also holds paid time off, holidays, the health allowance and more, so what the other rows do not name has its own row.
const NAMED_PAY = ['regularPayCents', 'overtimePayCents', 'commissionCents', 'reviewBonusCents', 'productionShareCents', 'techRewardsCents'];

function Paycheck({ check }) {
  const other = NAMED_PAY.reduce((left, key) => left - check[key], check.grossCents);
  return (
    <RowCard title="Latest paycheck" className={CARD}>
      {cents([
        ['Net paycheck', check.netCents, `Payday ${dayLabel(check.payDate)}`],
        ['Gross', check.grossCents, `Week of ${dayLabel(check.weekStart)}`],
        ['Base and overtime', check.regularPayCents + check.overtimePayCents],
        ['Commission', check.commissionCents],
        ['Reviews', check.reviewBonusCents],
        ['Route share and rewards', check.productionShareCents + check.techRewardsCents],
        ...(other > 0 ? [['Time off, holidays and other pay', other]] : []),
      ])}
    </RowCard>
  );
}

// The entries name a plan and its locked rate, never a customer or a price.
function Commission({ commission, entries }) {
  return (
    <>
      <RowCard title={`Commission in ${commission.year}`} className={CARD}>
        {cents([['Total', commission.yearToDateCents], ['Paid', commission.paidCents], ['Open', commission.unpaidCents]])}
      </RowCard>
      {entries.length > 0 && (
        <RowCard title="Recent commission" className={CARD}>
          {entries.map(({ id, planLabel, rateBps, paymentOn, milestoneLabel, status }) => (
            <OpenRow key={id} name={`${planLabel}, ${rateBps / 100}% locked`} note={[dayLabel(paymentOn), milestoneLabel].filter(Boolean).join(' · ')} value={ENTRY_STATUS[status] || 'Open'} />
          ))}
        </RowCard>
      )}
    </>
  );
}

function ReviewBonuses({ reviews, monthLabel }) {
  const { latestReview: latest, stepThresholdCount, stepAmountCents } = reviews;
  return (
    <RowCard title="Review bonuses" className={CARD}>
      {cents([
        [monthLabel, reviews.earnedCents],
        ['Each review', reviews.baseRateCents, stepThresholdCount > 0 && `${centsToDollars(stepAmountCents)} each at ${stepThresholdCount} reviews`],
      ])}
      {latest && <OpenRow name="Latest review" note={dayLabel(latest.earnedDate)} value={latest.overCap ? 'Monthly cap reached' : `+${centsToDollars(latest.amountCents)}`} />}
    </RowCard>
  );
}

export default function Earnings({ board }) {
  const { commission } = board;
  const { latestCheck, ownSoldPlanLines } = board.leanV3.fridayPay || {};
  return (
    <div className="lg:columns-2 lg:gap-6">
      {latestCheck && <Paycheck check={latestCheck} />}
      {(commission.yearToDateCents !== 0 || commission.paidCents !== 0 || commission.unpaidCents !== 0) && <Commission commission={commission} entries={ownSoldPlanLines || []} />}
      <ReviewBonuses reviews={board.reviews} monthLabel={board.monthLabel} />
      <section className={CARD}>
        <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">Pay statement</h3>
        <YearStatement titled={false} path="/tech/rewards-scoreboard/year-statement" />
      </section>
    </div>
  );
}
