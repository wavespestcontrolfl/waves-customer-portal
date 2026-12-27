// admin-ui-standard: v1
// Scoreboard, Earnings: every amount stays hidden until it is asked for, one at a time, and hides by itself again.
import { useCallback, useEffect, useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { centsToDollars, dayLabel } from '../../../components/payroll/payrollFormat';
import YearStatement from '../../../components/techRewards/YearStatement';
import { Button } from '../../../components/ui';

const SHOWN_MS = 10000;
const ENTRY_STATUS = { paid: 'Paid', offset_settled: 'Offset settled', refunded: 'Refund offset' };
const cents = (list) => list.map(([name, amount, note]) => <OpenRow key={name} name={name} note={note} value={centsToDollars(amount)} />);

// Closes after 10 seconds, and as soon as the app is left or loses focus.
function PrivateSheet({ title, onClose, children }) {
  useEffect(() => {
    const timer = window.setTimeout(onClose, SHOWN_MS);
    window.addEventListener('blur', onClose);
    window.addEventListener('pagehide', onClose);
    document.addEventListener('visibilitychange', onClose);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('pagehide', onClose);
      document.removeEventListener('visibilitychange', onClose);
    };
  }, [onClose]);
  return (
    <InfoSheet title={title} onClose={onClose}>
      <div role="status">Amounts hide in 10 seconds. Payroll confirms final amounts.</div>
      {children}
    </InfoSheet>
  );
}

// Gross also holds paid time off, holidays, the health allowance and more, so what the other rows do not name has its own row.
const NAMED_PAY = ['regularPayCents', 'overtimePayCents', 'commissionCents', 'reviewBonusCents', 'productionShareCents', 'techRewardsCents'];

function Paycheck({ check }) {
  const other = NAMED_PAY.reduce((left, key) => left - check[key], check.grossCents);
  return (
    <>
      <RowCard>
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
      <div>A finalized check does not confirm a bank deposit.</div>
    </>
  );
}

// The entries name a plan and its locked rate, never a customer or a price.
function Commission({ commission, entries }) {
  return (
    <>
      <RowCard title={`Recorded in ${commission.year}`}>
        {cents([['Total', commission.yearToDateCents], ['Paid', commission.paidCents], ['Open', commission.unpaidCents]])}
      </RowCard>
      {entries.length > 0 && (
        <RowCard title="Recent entries">
          {entries.map(({ id, planLabel, rateBps, paymentOn, milestoneLabel, status }) => (
            <OpenRow key={id} name={`${planLabel}, ${rateBps / 100}% locked`} note={[dayLabel(paymentOn), milestoneLabel].filter(Boolean).join(' · ')} value={ENTRY_STATUS[status] || 'Open'} />
          ))}
        </RowCard>
      )}
      <div>Paychecks can include these amounts.</div>
    </>
  );
}

function ReviewBonuses({ reviews }) {
  const { latestReview: latest, stepThresholdCount, stepAmountCents } = reviews;
  return (
    <>
      <RowCard>
        {cents([
          ['Review bonuses', reviews.earnedCents],
          ['Each review', reviews.baseRateCents, stepThresholdCount > 0 && `${centsToDollars(stepAmountCents)} each at ${stepThresholdCount} reviews`],
        ])}
        {latest && <OpenRow name="Latest review" note={dayLabel(latest.earnedDate)} value={latest.overCap ? 'Monthly cap reached' : `+${centsToDollars(latest.amountCents)}`} />}
      </RowCard>
      <div>Paychecks can include these amounts.</div>
    </>
  );
}

export default function Earnings({ board }) {
  const [shown, setShown] = useState(null);
  const hide = useCallback(() => setShown(null), []);
  const { commission, reviews, leanV3 } = board;
  const check = leanV3.fridayPay?.latestCheck;
  const rows = [
    check && { name: 'Latest paycheck', note: `Payday ${dayLabel(check.payDate)}`, amounts: <Paycheck check={check} /> },
    { name: 'Commission', note: String(commission.year), amounts: <Commission commission={commission} entries={leanV3.fridayPay?.ownSoldPlanLines || []} /> },
    { name: 'Review bonuses', note: board.monthLabel, amounts: <ReviewBonuses reviews={reviews} /> },
    { name: 'Pay statement', note: 'By year', amounts: <YearStatement titled={false} path="/tech/rewards-scoreboard/year-statement" /> },
  ].filter(Boolean);
  const open = rows.find(({ name }) => name === shown);
  return (
    <>
      <RowCard title="Pay">
        {rows.map(({ name, note }) => (
          <OpenRow key={name} name={name} note={note} action={<Button className="shrink-0" aria-label={`Show ${name}`} onClick={() => setShown(name)}>Show</Button>} />
        ))}
      </RowCard>
      {open && <PrivateSheet title={open.name} onClose={hide}>{open.amounts}</PrivateSheet>}
    </>
  );
}
