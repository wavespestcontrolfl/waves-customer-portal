// admin-ui-standard: v1
// Scoreboard, Earnings: every amount is on the page when it opens, and opens what it is made of.
import { useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { centsToDollars } from '../../../components/payroll/payrollFormat';
import YearStatement from '../../../components/techRewards/YearStatement';
import { commissionRows, paycheckRows, reviewRow } from './paycheck';
import { CARD } from './words';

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
            {open.lines.length > 1 && <OpenRow name="Total" value={centsToDollars(open.cents)} />}
          </RowCard>
        </InfoSheet>
      )}
    </>
  );
}

// `statementPath` is the picked technician's when the owner looks.
export default function Earnings({ board, statementPath = '/tech/rewards-scoreboard/year-statement' }) {
  const { commission, reviews } = board;
  const latestCheck = board.leanV3.fridayPay?.latestCheck;
  const sold = commissionRows(commission);
  return (
    <div className="lg:columns-2 lg:gap-6">
      {latestCheck && <Amounts title="Latest paycheck" rows={paycheckRows(latestCheck)} />}
      {sold.length > 0 && <Amounts title={`Commission in ${commission.year}`} rows={sold} />}
      <Amounts title="Review bonuses" rows={[
        ...(reviews.earnedCents > 0 ? [{ name: board.monthLabel, title: `Reviews in ${board.monthLabel}`, cents: reviews.earnedCents, lines: (reviews.lines || []).map(reviewRow) }] : []),
        { name: 'Each review', cents: reviews.baseRateCents, note: reviews.stepThresholdCount > 0 && `${centsToDollars(reviews.stepAmountCents)} each at ${reviews.stepThresholdCount} reviews` },
      ]} />
      <section className={CARD}>
        <h3 className="m-0 mb-2 text-18 font-medium text-zinc-900">Pay statement</h3>
        <YearStatement titled={false} path={statementPath} />
      </section>
    </div>
  );
}
