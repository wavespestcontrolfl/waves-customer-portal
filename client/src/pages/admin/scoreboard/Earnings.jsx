// admin-ui-standard: v1
// Scoreboard, Earnings: every amount is on the page when it opens, and opens what it is made of.
import { useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { centsToDollars, dayLabel } from '../../../components/payroll/payrollFormat';
import YearStatement from '../../../components/techRewards/YearStatement';
import { CARD } from './words';

const SETTLED = { offset_settled: 'Offset settled', refunded: 'Refund offset' };
const sum = (lines) => lines.reduce((total, { cents }) => total + cents, 0);
const notes = (...parts) => parts.filter(Boolean).join(' · ');

// A sale the technician made: whose it is, what it is, and its commission.
const saleLine = (sale, cents) => ({
  key: sale.id, name: sale.customerName || sale.planLabel, cents,
  note: notes(sale.customerName && sale.planLabel, sale.milestoneLabel, `${sale.rateBps / 100}%`, dayLabel(sale.paymentOn), SETTLED[sale.status]),
});
const reviewLine = (review, i) => ({ key: i, name: dayLabel(review.earnedDate), cents: review.amountCents, note: review.overCap ? 'Monthly cap reached' : review.status === 'paid' ? 'Paid' : 'Awaiting pay' });

// Amounts that open their lines. One with no lines only says its amount.
function Amounts({ title, rows }) {
  const [open, setOpen] = useState(null);
  return (
    <>
      <RowCard title={title} className={CARD}>
        {rows.map((row) => (
          <OpenRow key={row.name} name={row.name} note={row.note} value={centsToDollars(row.cents)} onOpen={row.lines?.length ? () => setOpen(row) : undefined} />
        ))}
      </RowCard>
      {open && (
        <InfoSheet title={open.title || open.name} onClose={() => setOpen(null)}>
          <RowCard>
            {open.lines.map((line) => <OpenRow key={line.key ?? line.name} name={line.name} note={line.note} value={centsToDollars(line.cents)} />)}
            <OpenRow name={open.title ? 'Total' : open.name} value={centsToDollars(open.cents)} />
          </RowCard>
        </InfoSheet>
      )}
    </>
  );
}

function paycheckRows({ payDate, weekStart, netCents, grossCents, lines }) {
  const row = (name, group) => ({ name, lines: lines[group], cents: sum(lines[group]) });
  return [
    { name: 'Net paycheck', note: `Payday ${dayLabel(payDate)}`, cents: netCents, lines: [{ name: 'Gross', cents: grossCents }, ...lines.withheld] },
    { name: 'Gross', note: `Week of ${dayLabel(weekStart)}`, cents: grossCents },
    row('Base and overtime', 'wages'),
    row('Commission', 'commission'),
    row('Reviews', 'reviews'),
    row('Route share and rewards', 'rewards'),
    row('Time off, holidays and other pay', 'other'),
  ].filter(({ cents }) => cents !== 0);
}

function commissionRows({ yearToDateCents, paidCents, unpaidCents }, sales) {
  const of = (key) => sales.filter((sale) => sale[key] > 0).map((sale) => saleLine(sale, sale[key]));
  return [
    { name: 'Total', title: 'Commission', cents: yearToDateCents, lines: sales.map((sale) => saleLine(sale, sale.commissionCents)) },
    { name: 'Paid', title: 'Paid commission', cents: paidCents, lines: of('paidCents') },
    { name: 'Open', title: 'Open commission', cents: unpaidCents, lines: of('openCents') },
  ];
}

export default function Earnings({ board }) {
  const { commission, reviews } = board;
  const { latestCheck, ownSoldPlanLines = [] } = board.leanV3.fridayPay || {};
  const sold = commission.yearToDateCents !== 0 || commission.paidCents !== 0 || commission.unpaidCents !== 0;
  return (
    <div className="lg:columns-2 lg:gap-6">
      {latestCheck && <Amounts title="Latest paycheck" rows={paycheckRows(latestCheck)} />}
      {sold && <Amounts title={`Commission in ${commission.year}`} rows={commissionRows(commission, ownSoldPlanLines)} />}
      <Amounts title="Review bonuses" rows={[
        { name: board.monthLabel, title: `Reviews in ${board.monthLabel}`, cents: reviews.earnedCents, lines: reviews.lines.map(reviewLine) },
        { name: 'Each review', cents: reviews.baseRateCents, note: reviews.stepThresholdCount > 0 && `${centsToDollars(reviews.stepAmountCents)} each at ${reviews.stepThresholdCount} reviews` },
      ]} />
      <section className={CARD}>
        <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">Pay statement</h3>
        <YearStatement titled={false} path="/tech/rewards-scoreboard/year-statement" />
      </section>
    </div>
  );
}
