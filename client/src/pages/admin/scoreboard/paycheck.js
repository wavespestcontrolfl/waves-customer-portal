// What each Earnings amount is made of, as rows: { key, name, note, cents }. The figures are the ones payroll stored.
import { centsToDollars, dayLabel } from '../../../components/payroll/payrollFormat';
import { PAY_ROWS } from '../../../components/techRewards/YearStatement';

// The names are the pay statement's, so one kind of pay has one name.
const PAY_NAMES = Object.fromEntries(PAY_ROWS);
const TAKEN_OUT = [
  ['federalIncomeTaxCents', 'Federal income tax'],
  ['socialSecurityCents', 'Social Security'],
  ['medicareCents', 'Medicare'],
  ['additionalMedicareCents', 'Additional Medicare'],
  ['simpleDeferralCents', 'SIMPLE IRA (pre-tax)'],
];
const OTHER_PAY = ['ptoPayCents', 'holidayPayCents', 'minimumWeekPayCents', 'holidayWorkPremiumCents', 'healthAllowanceCents', 'lineOvertimePremiumCents'];
const REWARD_NAMES = {
  monthly_score_bonus: PAY_NAMES.monthlyScoreBonusCents,
  season_top_prize: PAY_NAMES.seasonTopPrizeCents,
  season_bonus: PAY_NAMES.seasonBonusCents,
  stay_bonus: PAY_NAMES.stayBonusCents,
  december_gift: PAY_NAMES.decemberGiftCents,
};

const total = (rows) => rows.reduce((sum, { cents }) => sum + cents, 0);
const notes = (...parts) => parts.filter(Boolean).join(' · ');
const weekNote = (weekStart) => `Week of ${dayLabel(weekStart)}`;
const hours = (minutes) => `${Number((minutes / 60).toFixed(2))} hours`;
const shortDate = (ymd, format) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', ...format, timeZone: 'UTC' });
const monthNote = (ymd) => shortDate(ymd, { year: 'numeric' });
// The title over a list already says its year.
const day = (ymd) => shortDate(ymd, { day: 'numeric' });

// An amount and its rows. What the rows do not name is a row of its own, so they always add up to the amount.
function amount(name, cents, rows, rest = {}) {
  const lines = rows.filter((row) => row.cents !== 0);
  const left = cents - total(lines);
  return { ...rest, name, cents, lines: left === 0 ? lines : [...lines, { name: PAY_NAMES.otherCents, cents: left }] };
}

export const saleRow = (line) => ({
  key: line.id,
  name: line.customerName || line.planLabel || 'Commission',
  cents: line.cents,
  note: notes(line.customerName && line.planLabel, line.half, line.rateBps != null && `${line.rateBps / 100}%${line.mixedRate ? ' and 5%' : ''}`, line.date ? day(line.date) : weekNote(line.weekStart)),
});
export const reviewRow = (review, key) => ({
  key,
  name: day(review.earnedDate),
  cents: review.amountCents,
  note: review.overCap ? 'Monthly cap reached' : review.status !== 'paid' && 'Awaiting pay',
});
const paidReviewRow = (line) => ({
  key: line.id,
  name: line.date ? day(line.date) : PAY_NAMES.reviewBonusCents,
  cents: line.cents,
  note: line.catchUp ? 'Higher rate' : !line.date && weekNote(line.weekStart),
});
const rewardRow = (line) => ({
  key: line.id,
  name: REWARD_NAMES[line.kind],
  cents: line.cents,
  note: line.kind === 'monthly_score_bonus' && line.date ? monthNote(line.date) : (line.date || line.weekStart).slice(0, 4),
});

export function paycheckRows(check) {
  const { payLines = [], weekStart } = check;
  const of = (kind, row) => payLines.filter((line) => line.kind === kind).map(row);
  const wages = check.regularPayCents + check.overtimePayCents;
  const rewards = check.productionShareCents + check.techRewardsCents;
  return [
    amount('Net paycheck', check.netCents, [{ name: 'Gross', cents: check.grossCents }, ...TAKEN_OUT.map(([key, name]) => ({ name, cents: -(check[key] || 0) }))], { note: `Payday ${dayLabel(check.payDate)}` }),
    { name: 'Gross', note: weekNote(weekStart), cents: check.grossCents },
    amount('Regular and overtime', wages, [
      { name: PAY_NAMES.regularPayCents, cents: check.regularPayCents, note: `${hours(check.regularMinutes)} at ${centsToDollars(check.hourlyRateCents)}` },
      { name: PAY_NAMES.overtimePayCents, cents: check.overtimePayCents, note: `${hours(check.overtimeMinutes)} at 1.5 × ${centsToDollars(check.hourlyRateCents)}` },
    ]),
    amount('Commission', check.commissionCents, of('commission', saleRow)),
    amount('Reviews', check.reviewBonusCents, of('review_bonus', paidReviewRow)),
    amount('Production share and rewards', rewards, [
      { name: PAY_NAMES.productionShareCents, cents: check.productionShareCents, note: weekNote(weekStart) },
      ...payLines.filter((line) => REWARD_NAMES[line.kind]).map(rewardRow),
    ]),
    amount('Time off, holidays and other pay', check.grossCents - wages - check.commissionCents - check.reviewBonusCents - rewards,
      OTHER_PAY.map((key) => ({ name: PAY_NAMES[key], cents: check[key] || 0 }))),
  ].filter(({ cents }) => cents !== 0);
}

export function commissionRows({ yearToDateCents, paidCents, unpaidCents, lines = [] }) {
  const of = (status) => lines.filter((line) => line.status === status).map(saleRow);
  return [
    { name: 'Total', title: 'Commission', cents: yearToDateCents, lines: lines.map(saleRow) },
    { name: 'Paid', title: 'Paid commission', cents: paidCents, lines: of('paid') },
    { name: 'Open', title: 'Open commission', cents: unpaidCents, lines: of('open') },
  ].filter(({ cents }) => cents !== 0);
}
