import { useCallback, useEffect, useState } from 'react';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Select } from '../ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import { UiSurface } from '../ui/UiSurface';
import { adminFetch } from '../../lib/adminFetch';
import useTechScoreboard from '../../hooks/useTechScoreboard';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';
import { FridayPayCard, LeanScoreboardTopCards } from './TechLeanScoreboardCards';
import PersonalScorecard from './PersonalScorecard';
import YearStatement from './YearStatement';

// Tech Scorecard v2 (PR 8 of 8, owner rulings 2026-11-27 / 2026-11-28 Waterfall flat-cap lock).
// Shared between the technician's own Scoreboard tab (behind GATE_TECH_REWARDS_SCOREBOARD) and
// the owner's Scoreboard preview (admin only, not gated, with the "Waiting on you" panel).
// Owner monthly rating removed. No customer data is shown.

const TIER_LABELS = { gold: 'Gold', silver: 'Silver', none: 'Building' };
const TIER_STROKE_CLASS = { gold: 'waves-ring-tier-gold', silver: 'waves-ring-tier-silver', none: 'waves-ring-tier-none' };
const RING_RADIUS = 44;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

const STAY_FALLBACKS = {
  no_hire_date: { value: 'Hire date not on file', note: 'Add a hire date on file to track the $1,500 / $3,000 / $5,000 stay bonuses.' },
  hire_date_invalid: { value: 'Hire date needs correction', note: 'Update the hire date on the staff profile so payroll can schedule stay bonuses.' },
  hired_future: { value: 'Starts after hire date', note: 'The 1, 3 and 5 year stay bonuses begin once employment starts.' },
  all_complete: { value: 'All milestones earned', note: 'All 1, 3 and 5 year stay bonuses are settled.' },
};

function fmtScore(value) {
  if (value == null) return '—';
  return Number.isInteger(value) ? `${value}` : Number(value).toFixed(1);
}

function tierBadgeTone(tier) {
  if (tier === 'gold' || tier === 'silver') return 'strong';
  return 'neutral';
}

function Stat({ label, value, note }) {
  return <div className="grid gap-1 waves-surface-tile p-3">
    <span className="text-ui-caption text-ink-secondary">{label}</span>
    <span className="text-ui-title font-semibold text-ink-primary u-nums">{value}</span>
    {note && <span className="text-ui-caption text-ink-secondary">{note}</span>}
  </div>;
}

function ScoreRing({ monthly }) {
  const score = monthly.complete && monthly.score != null ? Math.max(0, Math.min(100, monthly.score)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - score / 100);
  const strokeClass = TIER_STROKE_CLASS[monthly.tier] || TIER_STROKE_CLASS.none;
  const ringLabel = monthly.complete
    ? `Monthly score ${fmtScore(monthly.score)} out of 100, ${TIER_LABELS[monthly.tier] || 'Building'}`
    : 'Monthly score not yet available';

  return <div className="flex items-center gap-4">
    <svg width="108" height="108" viewBox="0 0 108 108" role="img" aria-label={ringLabel} className="shrink-0 waves-ring-ink">
      <circle cx="54" cy="54" r={RING_RADIUS} fill="none" className="waves-ring-track" strokeWidth="10" />
      {monthly.complete && <circle
        cx="54"
        cy="54"
        r={RING_RADIUS}
        fill="none"
        className={strokeClass}
        strokeWidth="10"
        strokeLinecap="round"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 54 54)"
      />}
      <text x="54" y="52" textAnchor="middle" fill="currentColor" className="text-20 font-semibold">
        {monthly.complete ? fmtScore(monthly.score) : '—'}
      </text>
      <text x="54" y="70" textAnchor="middle" fill="currentColor" className="text-14 text-ink-secondary">
        {monthly.complete ? '/ 100' : 'No data'}
      </text>
    </svg>
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={tierBadgeTone(monthly.tier)}>{monthly.complete ? (TIER_LABELS[monthly.tier] || 'Building') : 'No score yet'}</Badge>
        <span className="text-ui-caption text-ink-secondary">
          {monthly.status === 'in_progress' ? 'Month in progress' : (monthly.status === 'pre_hire' ? 'Before hire date' : 'Month closed')}
        </span>
      </div>
      {monthly.safetyCapped && <p className="m-0 text-ui-caption font-medium text-alert-fg">
        Safety cap active: held at 79 (uncapped {fmtScore(monthly.uncappedScore)}).
      </p>}
      <p className="m-0 text-ui-caption text-ink-secondary">
        Gold 90+ = $200/mo ($300 on 3rd+ straight Gold) · Silver 80–89 = $100/mo.
      </p>
    </div>
  </div>;
}

function reviewNoteText(reviews) {
  const rateWords = reviews.stepThresholdCount && reviews.stepAmountCents
    ? `${centsToDollars(reviews.baseRateCents)} each, ${centsToDollars(reviews.stepAmountCents)} each for all reviews at ${reviews.stepThresholdCount}+`
    : `${centsToDollars(reviews.baseRateCents)} each`;
  const capWords = reviews.monthlyCapCount ? ` (up to ${reviews.monthlyCapCount}/mo)` : '';
  const stepFlag = reviews.stepReached ? ' · Step rate active!' : '';
  return `${reviews.count} confirmed Google ${reviews.count === 1 ? 'review' : 'reviews'} · ${rateWords}${capWords}${stepFlag}.`;
}

function MoneySummaryCard({ scoreboard, personal = false }) {
  const { moneyThisMonth, reviews, commission } = scoreboard;
  const monthlyBonusNote = moneyThisMonth.planPending ? 'Signed rewards plan pending' : personal
    ? (moneyThisMonth.monthlyBonusPaid ? 'Paid' : moneyThisMonth.monthlyBonusEligible === false ? 'Not eligible' :
      moneyThisMonth.monthlyBonusPayDate ? `Estimate for ${dayLabel(moneyThisMonth.monthlyBonusPayDate)}. Must be employed on payday.` : 'Estimate only')
    : moneyThisMonth.monthlyBonusEligible === false
    ? 'Monthly score bonuses begin Jan 2027.'
    : moneyThisMonth.monthlyBonusPaid
      ? 'Paid on your paycheck.'
      : moneyThisMonth.monthlyBonusCents > 0 && moneyThisMonth.monthlyBonusPayDate
        ? `Estimate. Paid ${dayLabel(moneyThisMonth.monthlyBonusPayDate)} if employed on payday.`
        : 'Score 80+ for Silver ($100) or 90+ for Gold ($200).';

  return <Card className="grid gap-4 p-4" aria-label={personal ? 'Monthly reward details' : 'Money earned this month'}>
    <h3 className="m-0 text-ui-title font-semibold waves-heading">{personal ? 'Reward details' : 'Money earned'} — {scoreboard.monthLabel}</h3>
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <Stat
        label="Total rewards this month"
        value={centsToDollars(moneyThisMonth.totalCents)}
        note="Monthly score bonus + confirmed Google review bonuses."
      />
      <Stat
        label="Monthly score bonus"
        value={moneyThisMonth.planPending ? 'Pending' : centsToDollars(moneyThisMonth.monthlyBonusCents)}
        note={monthlyBonusNote}
      />
      <Stat
        label="Google review bonuses"
        value={centsToDollars(moneyThisMonth.reviewBonusCents)}
        note={reviewNoteText(reviews)}
      />
      <Stat
        label={`Commission recorded, ${commission.year}`}
        value={centsToDollars(commission.yearToDateCents)}
        note={`${commission.recordedThrough ? `Through ${dayLabel(commission.recordedThrough.weekEnd)}.` : 'Through last pay run.'} ${centsToDollars(commission.paidCents)} paid, ${centsToDollars(commission.unpaidCents)} open.`}
      />
    </div>
  </Card>;
}

function InstantReviewNotice({ reviews, monthLabel }) {
  if (!reviews.latestReview) return null;
  const latest = reviews.latestReview;
  return <Card className="flex flex-wrap items-center justify-between gap-2 waves-tint-success p-3" role="status" aria-label="Latest review notice">
    <div className="grid gap-0.5">
      <span className="text-ui-body font-semibold">
        Latest review landed on {dayLabel(latest.earnedDate)} — {latest.overCap ? 'monthly cap reached' : `+${centsToDollars(latest.amountCents)}`}
      </span>
      <span className="text-ui-caption">
        {reviews.count} confirmed {reviews.count === 1 ? 'review' : 'reviews'} in {monthLabel}
        {reviews.stepReached && reviews.stepAmountCents ? ` · All capped reviews upgraded to ${centsToDollars(reviews.stepAmountCents)} each.` : '.'}
      </span>
    </div>
    <Badge tone="strong">{reviews.count} {reviews.count === 1 ? 'review' : 'reviews'}</Badge>
  </Card>;
}

function partStatusBadge(part) {
  if (part.status === 'owner_missing') return <Badge>Full points (waiting on office)</Badge>;
  if (part.status === 'low_volume') return <Badge>Re-weighted (low volume)</Badge>;
  return null;
}

function PartsCard({ parts }) {
  return <Card className="grid gap-3 p-4" aria-label="Monthly score parts">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="m-0 text-ui-title font-semibold waves-heading">Six measured parts</h3>
      <span className="text-ui-caption text-ink-secondary">Missing office data scores full points; low-volume parts re-weight automatically.</span>
    </div>
    <Table aria-label="Score parts">
      <THead>
        <TR><TH>Part</TH><TH>Details</TH><TH align="right">Weight</TH><TH align="right">Score</TH></TR>
      </THead>
      <TBody>
        {parts.map(part => <TR key={part.key}>
          <TD>
            <div className="grid gap-0.5">
              <span className="font-medium">{part.label}</span>
              <span className="text-ui-caption text-ink-secondary">{part.target}</span>
            </div>
          </TD>
          <TD>
            <div className="flex flex-wrap items-center gap-2">
              {partStatusBadge(part)}
              <span className="text-ui-caption text-ink-secondary">{part.detail}</span>
            </div>
          </TD>
          <TD nums align="right">{part.weight}%</TD>
          <TD nums align="right">{part.status === 'low_volume' ? 'Re-weighted' : `${fmtScore(part.score)}%`}</TD>
        </TR>)}
      </TBody>
    </Table>
  </Card>;
}

function chipStyle(chip) {
  if (chip.tier === 'gold') return 'waves-tint-warn border';
  if (chip.tier === 'silver') return 'waves-pill-selected';
  if (chip.status === 'upcoming' || chip.status === 'pre_hire') return 'border border-dashed border-zinc-200 bg-zinc-50 text-ink-tertiary';
  return 'waves-surface-tile text-ink-primary';
}

function MonthChip({ chip }) {
  return <div className={`grid gap-0.5 rounded-lg border px-2.5 py-1.5 text-center ${chipStyle(chip)}`}>
    <span className="text-ui-caption font-medium">{chip.label}</span>
    <span className="text-ui-caption">{chip.score != null ? `${fmtScore(chip.score)}` : (chip.status === 'upcoming' ? 'Soon' : '—')}</span>
  </div>;
}

function StreakAndSeasonCard({ streak, planPending, busySeason, onSelectPrizeChoice, prizeBusy }) {
  const streakLine = planPending ? 'Gold streak tracked. Bonus pending a signed rewards plan.' : streak.streakBonusUnlocked
    ? `3+ straight Gold months unlocked — ${centsToDollars(30000)}/mo rate active.`
    : streak.currentGoldStreak > 0
      ? `${streak.currentGoldStreak} straight Gold ${streak.currentGoldStreak === 1 ? 'month' : 'months'} — reach 3 in a row for $300/mo.`
      : 'Score 90+ for 3 straight months to unlock $300/mo.';

  const prizeStatus = busySeason.planPending ? 'Seasonal award pending a signed rewards plan.' : busySeason.eligible === false
    ? 'Busy-season top prize starts Mar 2027 ($500 flat or 2 paid days off for Gold in 5 of 6 months).'
    : busySeason.paidCents != null
      ? `Paid ${centsToDollars(busySeason.paidCents)} on paycheck.`
      : busySeason.choice === 'paid_days_off'
        ? 'Elected: 2 paid days off (cash payout skipped).'
        : busySeason.qualified && busySeason.payDate
          ? `Qualified! $500 flat (or 2 paid days off) due ${dayLabel(busySeason.payDate)}.`
          : `${busySeason.goldMonths} of ${busySeason.requiredGoldMonths} Gold months needed (Mar–Aug).${busySeason.payDate ? ` Paid ${dayLabel(busySeason.payDate)}.` : ''}`;

  return <div className="grid gap-4 lg:grid-cols-2">
    <Card className="grid gap-3 p-4" aria-label="Gold streak">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-ui-title font-semibold waves-heading">Gold streak</h3>
        <Badge tone={streak.streakBonusUnlocked ? 'strong' : 'neutral'}>{streak.currentGoldStreak} in a row</Badge>
      </div>
      <p className="m-0 text-ui-caption text-ink-secondary">{streakLine}</p>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {streak.chips.map(chip => <MonthChip key={chip.month} chip={chip} />)}
      </div>
    </Card>

    <Card className="grid gap-3 p-4" aria-label="Busy-season top prize">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-ui-title font-semibold waves-heading">{busySeason.year} busy-season top prize</h3>
        <Badge tone={busySeason.qualified ? 'strong' : 'neutral'}>{busySeason.goldMonths} / 6 Gold</Badge>
      </div>
      <p className="m-0 text-ui-caption text-ink-secondary">{prizeStatus}</p>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {busySeason.months.map(chip => <MonthChip key={chip.month} chip={chip} />)}
      </div>
      {onSelectPrizeChoice && busySeason.eligible !== false && busySeason.year >= 2027 && busySeason.paidCents == null && (
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-200 pt-2">
          <span className="text-ui-caption text-ink-secondary">Top prize choice:</span>
          <Button
            type="button"
            variant={busySeason.choice === 'cash' ? 'primary' : 'secondary'}
            disabled={prizeBusy || busySeason.choice === 'cash'}
            onClick={() => onSelectPrizeChoice(busySeason.year, 'cash')}
          >
            $500 flat cash
          </Button>
          <Button
            type="button"
            variant={busySeason.choice === 'paid_days_off' ? 'primary' : 'secondary'}
            disabled={prizeBusy || busySeason.choice === 'paid_days_off'}
            onClick={() => onSelectPrizeChoice(busySeason.year, 'paid_days_off')}
          >
            2 paid days off
          </Button>
        </div>
      )}
    </Card>
  </div>;
}

function StayBonusCard({ stayBonus }) {
  const fallback = stayBonus?.reason ? (STAY_FALLBACKS[stayBonus.reason] || STAY_FALLBACKS.all_complete) : null;
  return <Card className="grid gap-2 p-4" aria-label="Anniversary stay bonus">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="m-0 text-ui-title font-semibold waves-heading">Anniversary stay bonus</h3>
      <span className="text-ui-caption text-ink-secondary">Flat milestones: $1,500 Yr 1 · $3,000 Yr 3 · $5,000 Yr 5</span>
    </div>
    {fallback
      ? <Stat label="Next milestone" value={fallback.value} note={fallback.note} />
      : <Stat
        label={`${stayBonus.years}-year stay bonus (${stayBonus.status === 'due' ? 'Due for payroll' : 'Upcoming'})`}
        value={`${centsToDollars(stayBonus.amountCents)} on ${dayLabel(stayBonus.dueDate)}`}
        note="Flat anniversary bonus paid through payroll when employed on payday."
      />}
  </Card>;
}

export function ScoreboardView({ scoreboard, onMonthChange, onSelectPrizeChoice, prizeBusy }) {
  return <UiSurface density="comfortable" className="grid gap-4" aria-label={`Scoreboard for ${scoreboard.technician.name}`}>
    <LeanScoreboardTopCards scoreboard={scoreboard} />
    <Card className="grid gap-4 p-4" aria-label="Monthly score summary">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="m-0 text-ui-title font-semibold waves-heading">{scoreboard.monthLabel} score</h3>
          <p className="m-0 text-ui-caption text-ink-secondary">As of {dayLabel(scoreboard.asOf)}. Updates daily from measured work.</p>
        </div>
        {onMonthChange && scoreboard.availableMonths?.length > 0 && (
          <Field label="Month">
            <Select value={scoreboard.month} onChange={e => onMonthChange(e.target.value)} aria-label="Scoreboard month">
              {scoreboard.availableMonths.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
            </Select>
          </Field>
        )}
      </div>
      <ScoreRing monthly={scoreboard.monthly} />
    </Card>

    <InstantReviewNotice reviews={scoreboard.reviews} monthLabel={scoreboard.monthLabel} />
    <MoneySummaryCard scoreboard={scoreboard} />
    <FridayPayCard fridayPay={scoreboard.leanV3?.fridayPay} />
    <PartsCard parts={scoreboard.monthly.parts || []} />
    <StreakAndSeasonCard
      streak={scoreboard.streak}
      planPending={scoreboard.moneyThisMonth.planPending}
      busySeason={scoreboard.busySeason}
      onSelectPrizeChoice={onSelectPrizeChoice}
      prizeBusy={prizeBusy}
    />
    <StayBonusCard stayBonus={scoreboard.stayBonus} />
  </UiSurface>;
}

// Staff page, Time > Scoreboard: the signed-in technician's own board (GATE_TECH_REWARDS_SCOREBOARD).
export default function Scoreboard() {
  const [selectedMonth, setSelectedMonth] = useState('');
  const board = useTechScoreboard(selectedMonth);
  if (board.status === 'off') return null;

  const data = board.scoreboard;
  return <UiSurface density="touch" aria-label="Scoreboard">
    {board.status === 'loading' && <p role="status">Loading…</p>}
    {board.status === 'error' && <p role="alert" className="text-alert-fg">{board.error}</p>}
    {board.status === 'ready' && <PersonalScorecard
      key={`${data.technician.id}:${data.month}`} board={data} onMonthChange={setSelectedMonth}
      parts={<PartsCard parts={data.monthly.parts || []} />}
      history={<div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {data.streak.chips.map(chip => <MonthChip key={chip.month} chip={chip} />)}
      </div>}
      notice={<InstantReviewNotice reviews={data.reviews} monthLabel={data.monthLabel} />}
      privateDetails={<>
        <MoneySummaryCard scoreboard={data} personal />
        <StayBonusCard stayBonus={data.stayBonus} />
        <YearStatement path="/tech/rewards-scoreboard/year-statement" />
      </>}
    />}
  </UiSurface>;
}

async function call(path, options) {
  const response = await adminFetch(`/admin/tech-rewards-scoreboard${path}`, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Scoreboard request failed (${response.status}).`);
  return data;
}

function WaitingOnYouPanel({ waiting, busyId, onResolveTruckCheck, onSavePrizeChoice }) {
  if (!waiting) return null;
  const { truckPhotoChecks = [], topPrizeChoices = [], missingHireDates = [], totalCount = 0 } = waiting;

  return <Card className="grid gap-3 p-4" aria-label="Waiting on you">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 className="m-0 text-ui-title font-semibold waves-heading">Waiting on you</h3>
        <p className="m-0 text-ui-caption text-ink-secondary">Only flagged truck checks, busy-season prize choices, and missing hire dates appear here.</p>
      </div>
      <Badge tone={totalCount > 0 ? 'strong' : 'neutral'}>{totalCount} open</Badge>
    </div>

    {totalCount === 0 && <p className="m-0 text-ui-caption text-ink-secondary">Nothing waiting on you right now.</p>}

    {truckPhotoChecks.length > 0 && <div className="grid gap-2">
      <h4 className="m-0 text-ui-body font-medium">Flagged truck photo checks</h4>
      {truckPhotoChecks.map(item => <div key={item.id} className="grid gap-2 rounded-lg border waves-tint-warn p-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium">{item.technicianName || 'Technician'} · {item.vehicleLabel || 'Truck'}</span>
          <span className="text-ui-caption text-ink-secondary">Payday {dayLabel(item.paydayDate)}</span>
        </div>
        <p className="m-0 text-ui-caption text-ink-secondary">
          {item.reusedDetected ? 'Reused photo flagged. ' : ''}
          {item.disagreedSlots?.length ? `Appealed: ${item.disagreedSlots.join(', ')}. ` : ''}
          {item.disagreeNote ? `Note: "${item.disagreeNote}"` : ''}
        </p>
        {item.flaggedPhotos?.some(p => p.viewUrl) && <div className="flex flex-wrap gap-2">
          {item.flaggedPhotos.filter(p => p.viewUrl).map(p => (
            <a key={p.label} href={p.viewUrl} target="_blank" rel="noreferrer" className="text-ui-caption underline">
              View {p.label}
            </a>
          ))}
        </div>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" disabled={busyId === item.id} onClick={() => onResolveTruckCheck(item.id, 'upheld')}>
            Uphold fail
          </Button>
          <Button type="button" disabled={busyId === item.id} onClick={() => onResolveTruckCheck(item.id, 'overridden_pass')}>
            Override to pass
          </Button>
        </div>
      </div>)}
    </div>}

    {topPrizeChoices.length > 0 && <div className="grid gap-2">
      <h4 className="m-0 text-ui-body font-medium">Busy-season top prize payout choice</h4>
      {topPrizeChoices.map(item => <div key={`${item.technicianId}-${item.seasonYear}`} className="flex flex-wrap items-center justify-between gap-2 waves-surface-tile p-3">
        <div>
          <span className="font-medium">{item.technicianName}</span>
          <span className="ml-2 text-ui-caption text-ink-secondary">{item.goldMonths}/6 Gold ({item.seasonYear}) · Due {dayLabel(item.payDate)}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant={item.choice === 'cash' ? 'primary' : 'secondary'}
            disabled={busyId === item.technicianId || item.choice === 'cash'}
            onClick={() => onSavePrizeChoice(item.technicianId, item.seasonYear, 'cash')}
          >
            $500 cash
          </Button>
          <Button
            type="button"
            variant={item.choice === 'paid_days_off' ? 'primary' : 'secondary'}
            disabled={busyId === item.technicianId || item.choice === 'paid_days_off'}
            onClick={() => onSavePrizeChoice(item.technicianId, item.seasonYear, 'paid_days_off')}
          >
            2 paid days off
          </Button>
        </div>
      </div>)}
    </div>}

    {missingHireDates.length > 0 && <div className="grid gap-1">
      <h4 className="m-0 text-ui-body font-medium">Missing hire dates</h4>
      <ul className="m-0 list-disc pl-5 text-ui-caption text-ink-secondary">
        {missingHireDates.map(item => <li key={item.technicianId}>
          {item.technicianName} ({item.reason === 'invalid' ? 'unreadable date on profile' : 'no hire date on profile'})
        </li>)}
      </ul>
    </div>}
  </Card>;
}

// Staff page, Team > Scoreboard preview (admin only, works with the gate off).
export function ScoreboardPreview() {
  const [technicians, setTechnicians] = useState(null);
  const [waiting, setWaiting] = useState(null);
  const [technicianId, setTechnicianId] = useState('');
  const [selectedMonth, setSelectedMonth] = useState('');
  const [board, setBoard] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const loadWaiting = useCallback(async () => {
    try {
      const data = await call('/waiting-on-you');
      setWaiting(data.waitingOnYou || null);
    } catch {
      // Non-fatal: keep preview usable even if waiting-on-you fails separately
    }
  }, []);

  useEffect(() => {
    let live = true;
    call('').then(data => { if (live) setTechnicians(data.technicians); }).catch(failure => { if (live) setError(failure.message); });
    loadWaiting();
    return () => { live = false; };
  }, [loadWaiting]);

  useEffect(() => {
    if (!technicianId) { setBoard(null); return undefined; }
    let live = true;
    setBoard(null); setError('');
    const query = selectedMonth ? `?month=${encodeURIComponent(selectedMonth)}` : '';
    call(`/${encodeURIComponent(technicianId)}${query}`)
      .then(data => { if (live) setBoard(data.scoreboard); })
      .catch(failure => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [technicianId, selectedMonth, reloadTick]);

  async function handleResolveTruckCheck(checkId, decision) {
    setBusyId(checkId); setError(''); setNotice('');
    try {
      await call(`/truck-photo-checks/${encodeURIComponent(checkId)}/resolve`, { method: 'POST', body: { decision } });
      setNotice(decision === 'overridden_pass' ? 'Truck photo check overridden to pass.' : 'Truck photo check fail upheld.');
      await loadWaiting();
      setReloadTick(t => t + 1);
    } catch (failure) { setError(failure.message); }
    finally { setBusyId(''); }
  }

  async function handleSavePrizeChoice(targetTechId, seasonYear, choice) {
    setBusyId(targetTechId); setError(''); setNotice('');
    try {
      await call(`/${encodeURIComponent(targetTechId)}/season-prize-choice`, { method: 'PUT', body: { seasonYear, choice } });
      setNotice(choice === 'paid_days_off' ? 'Saved: 2 paid days off selected for busy-season top prize.' : 'Saved: $500 flat cash selected for busy-season top prize.');
      await loadWaiting();
      setReloadTick(t => t + 1);
    } catch (failure) { setError(failure.message); }
    finally { setBusyId(''); }
  }

  return <UiSurface density="comfortable" className="grid gap-4">
    <WaitingOnYouPanel
      waiting={waiting}
      busyId={busyId}
      onResolveTruckCheck={handleResolveTruckCheck}
      onSavePrizeChoice={handleSavePrizeChoice}
    />
    <Card className="grid gap-4 p-4" aria-label="Scoreboard preview">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="m-0 text-ui-title font-semibold waves-heading">Scoreboard preview</h2>
          <p className="m-0 text-ui-caption text-ink-secondary">What one technician sees on their own Scoreboard tab. Check the numbers here before turning the technician view on.</p>
        </div>
        <Field label="Technician">
          <Select value={technicianId} onChange={event => { setTechnicianId(event.target.value); setSelectedMonth(''); }} disabled={!technicians}>
            <option value="">Choose a technician</option>
            {(technicians || []).map(t => <option key={t.id} value={t.id}>{t.active === false ? `${t.name} (no longer active)` : t.name}</option>)}
          </Select>
        </Field>
      </div>
      {notice && <p role="status" className="m-0 text-ui-caption text-ink-primary">{notice}</p>}
      {error && <p role="alert" className="m-0 text-ui-caption text-alert-fg">{error}</p>}
      {technicianId && !board && !error && <p role="status" className="m-0">Loading…</p>}
      {board && <ScoreboardView
        scoreboard={board}
        onMonthChange={setSelectedMonth}
        onSelectPrizeChoice={(year, choice) => handleSavePrizeChoice(technicianId, year, choice)}
        prizeBusy={busyId === technicianId}
      />}
      {technicianId && <YearStatement key={technicianId} path={`/admin/tech-rewards-scoreboard/${encodeURIComponent(technicianId)}/year-statement`} />}
    </Card>
  </UiSurface>;
}
