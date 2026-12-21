import { useEffect, useState } from 'react';
import { ChevronRight, Gift, Lock, Star, TrendingUp, Trophy } from 'lucide-react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Select } from '../ui/Select';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';
import { DailyRingsStrip, FridayPayCard, LADDER_RUNGS, ladderPrepayLine, WeeklyPaceCard } from './TechLeanScoreboardCards';
import './personal-scorecard.css';

const sections = ['Overview', 'Sales', 'Reviews', 'Bonuses'];

function Track({ value, goal }) {
  if (!(goal > 0) || value == null) return null;
  const segments = Math.min(24, goal);
  return <span className="personal-track" aria-hidden="true" style={{ '--segments': segments }}>
    {Array.from({ length: segments }, (_, i) => <span key={i} data-filled={i < value / goal * segments} />)}
  </span>;
}

function Milestone({ icon: Icon, title, note, value, goal, detail, onClick }) {
  return <button type="button" className="personal-milestone" onClick={onClick}>
    <span className="flex items-center gap-3">
      <span className="personal-icon"><Icon size={20} aria-hidden /></span>
      <span className="grid flex-1"><strong>{title}</strong><span className="text-ink-secondary">{note}</span></span>
      {value != null && <strong>{value}{goal > 0 && ` / ${goal}`}</strong>}
      <ChevronRight size={18} aria-hidden />
    </span>
    <Track value={value} goal={goal} />
    {detail && <span>{detail}</span>}
  </button>;
}

function pilotEnabled(ladder) {
  return ladder?.gateEnabled === true && ladder.pilotActive === true;
}

function nextPlanGoal(ladder) {
  return ladder?.plansToNextTier > 0 ? ladder.effectivePlans90d + ladder.plansToNextTier : null;
}

function Sales({ ladder, commission, revealed }) {
  const live = pilotEnabled(ladder);
  const pending = ladder?.hasLadderEvents === false;
  return <>
    {ladder ? <>
      <div className="personal-hero">
        <div className="flex items-center justify-between gap-2">
          <strong>Eligible pest plans</strong>
          <strong className="personal-medal">{live ? 'Pilot active' : 'Pilot off'}</strong>
        </div>
        <strong className="text-3xl">{ladder.effectiveRateBps == null ? 'Rate pending' : `${ladder.effectiveRateBps / 100}%`}</strong>
        <span>{!live ? 'Higher tiers are a preview only. They require written activation.' :
          ladder.qualityGateMet === false ? `Base rate applies. Prior-month quality needs ${ladder.qualityGateMinScore} points.` :
            'Rates vary by service. Commission follows eligible payments collected.'}</span>
      </div>
      <Card className="grid gap-3 p-4">
        {pending ? <strong>Plan progress will appear after your first verified sale.</strong> : <>
        <strong className="text-ui-title">{ladder.tierLabel} · {live ? 'Plan tier' : 'Pilot preview'}</strong>
        <span>{ladder.effectivePlans90d} qualifying plans in 90 days</span>
        <Track value={ladder.effectivePlans90d} goal={nextPlanGoal(ladder) ?? ladder.effectivePlans90d} />
        <strong>{nextPlanLabel(ladder)}</strong>
        </>}
        {LADDER_RUNGS.map(rung => <div key={rung.key} className="personal-row">
          <span>{rung.label} · {rung.range} plans</span><strong>{rung.rate}</strong>
        </div>)}
        <span className="text-ink-secondary">Only verified recurring plans you sold count. Lawn and tree &amp; shrub plans cap at 13%. Commercial and one-time sales stay at 10%.</span>
        {!pending && ladder.activePlans90d != null && <span>{ladder.activePlans90d} active · {ladder.earlyCancels90d} early cancellations deducted</span>}
      </Card>
    </> : <Card className="p-4">Sales tier data is unavailable for this month.</Card>}
    {revealed && <>
      <Card className="grid gap-2 p-4">
        <strong>Commission recorded in {commission.year}</strong>
        <strong className="text-ui-title">{centsToDollars(commission.yearToDateCents)}</strong>
        <span>{centsToDollars(commission.paidCents)} paid · {centsToDollars(commission.unpaidCents)} open</span>
        {ladder && ladderPrepayLine(ladder)}
      </Card>
    </>}
  </>;
}

function nextPlanLabel(ladder) {
  const n = ladder.plansToNextTier;
  if (!ladder.nextTierLabel) return ladder.tier === 'top_producer' ? 'Highest plan tier' : null;
  return `${n} ${n === 1 ? 'plan' : 'plans'} to ${ladder.nextTierLabel}`;
}

function Reviews({ reviews, revealed, notice }) {
  const { count, countedCount, monthlyCapCount, stepThresholdCount, stepReached, paidCount } = reviews;
  const stepped = stepThresholdCount > 0 && reviews.stepAmountCents != null;
  return <>
    <div className="personal-hero">
      <strong>Confirmed Google reviews</strong>
      <strong className="text-3xl">{count}</strong>
      {stepped && <span>{stepReached ? 'Higher rate reached for all counted reviews' : `At ${stepThresholdCount}, the higher rate applies to all counted reviews.`}</span>}
    </div>
    <Card className="grid gap-3 p-4">
      <strong>Review bonus · {countedCount}{monthlyCapCount && ` / ${monthlyCapCount}`} counted</strong>
      <Track value={countedCount} goal={monthlyCapCount} />
      <span>{paidCount} paid{monthlyCapCount > 0 && (countedCount >= monthlyCapCount ? ' · Monthly cap reached' : ` · Monthly cap of ${monthlyCapCount}`)}</span>
      <strong className="personal-row">Quality score</strong>
      <span>Google reviews pay separately and do not change your monthly quality score.</span>
      <span className="text-ink-secondary">{stepped && `The bonus rate changes separately at ${stepThresholdCount}. `}No star rating is required.</span>
      {revealed && <>
        <strong className="personal-row">{centsToDollars(reviews.earnedCents)} in review bonuses</strong>
        <span>{centsToDollars(reviews.baseRateCents)} each{stepped && ` · ${centsToDollars(reviews.stepAmountCents)} each from ${stepThresholdCount}, including earlier reviews`}</span>
      </>}
    </Card>
    {revealed && notice}
  </>;
}

function SeasonProgress({ busySeason, revealed }) {
  if (busySeason.planPending) return <>
    <span>{busySeason.goldMonths} / 6 Gold</span>
    <Track value={busySeason.goldMonths} goal={busySeason.requiredGoldMonths} />
    <span>Seasonal award pending plan confirmation.</span>
  </>;
  if (busySeason.eligible === false) return <span>Busy-season top prize starts Mar 2027.</span>;
  const status = busySeason.paidCents != null ? 'Paid' : busySeason.status === 'running' ? 'In progress'
    : busySeason.status === 'upcoming' ? 'Upcoming' : busySeason.qualified ? 'Qualified' : 'Not qualified';
  return <>
    <span>{busySeason.goldMonths} / 6 Gold</span>
    <Track value={busySeason.goldMonths} goal={busySeason.requiredGoldMonths} />
    <span>{busySeason.requiredGoldMonths} Gold months needed · {status}</span>
    {revealed && <span>
      {busySeason.paidCents != null ? `${centsToDollars(busySeason.paidCents)} paid`
        : busySeason.prizeCents > 0 ? `Potential prize · ${centsToDollars(busySeason.prizeCents)}${busySeason.altPaidDaysOff > 0 ? ` or ${busySeason.altPaidDaysOff} paid days off` : ''}` : null}
    </span>}
  </>;
}

function Bonuses({ board, months, revealed, privateDetails, history }) {
  const { monthly, busySeason, stayBonus, moneyThisMonth } = board;
  return <>
    <div className="personal-hero">
      <strong>Gold streak</strong>
      <strong className="text-3xl">{months}{months < 3 && ' / 3'} months</strong>
      <span>{months >= 3 ? 'Three straight Gold months reached' : 'Finish three months in a row at Gold for the streak milestone.'}</span>
    </div>
    <Card className="grid gap-3 p-4">
      <strong>Monthly score bonus</strong>
      {moneyThisMonth.planPending ? <span>Bonus estimates will appear once Waves verifies your signed rewards plan.</span> :
      <span>{moneyThisMonth.monthlyBonusPaid ? 'Paid on your paycheck.' : moneyThisMonth.monthlyBonusEligible === false
        ? 'Monthly score bonuses begin Jan 2027.' : monthly.status === 'closed' ? 'Month closed' : 'In progress · Silver at 80, Gold at 90'}</span>}
      {history}
      <strong className="personal-row">Busy season · March–August {busySeason.year}</strong>
      <SeasonProgress busySeason={busySeason} revealed={revealed} />
      {stayBonus?.dueDate && <span className="personal-row">{stayBonus.years}-year milestone · {dayLabel(stayBonus.dueDate)}</span>}
    </Card>
    {revealed && privateDetails}
  </>;
}

function ScoreSummary({ board, months, parts, onBonuses }) {
  const [expanded, setExpanded] = useState(false);
  const { monthly } = board;
  const closed = monthly.status === 'closed';
  const score = monthly.complete ? monthly.score : null;
  const tier = score == null ? 'Building' : ({ gold: 'Gold', silver: 'Silver' }[monthly.tier] || 'Building');
  const onTrack = !closed && tier === 'Gold' && board.moneyThisMonth.monthlyBonusEligible !== false;
  return <>
    <div className="personal-hero">
      <div className="flex items-center gap-4">
        <div className="personal-ring" role="img" aria-label={score == null ? 'Monthly score not yet available' : `Monthly score ${score} out of 100, ${tier}`}
          style={{ '--score': `${Math.max(0, Math.min(score ?? 0, 100))}%` }}>
          <strong>{score ?? '—'}</strong><span>of 100</span>
        </div>
        <div className="grid gap-1">
          <span>{board.monthLabel} · {closed ? 'Closed' : 'In progress'}</span>
          <strong className="personal-rank"><Trophy size={21} aria-hidden />{tier}</strong>
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide my six scores' : 'See my six scores'}</button>
        </div>
      </div>
      <button type="button" className="personal-streak" onClick={onBonuses}>
        <span aria-hidden>{[1, 2, 3].map(n => <span key={n} data-earned={n <= months}>{n <= months ? <Star size={14} fill="currentColor" /> : n}</span>)}</span>
        <span><strong>{months} straight Gold {months === 1 ? 'month' : 'months'}</strong>
          {onTrack && <span className="block">On track for {months + 1}</span>}</span>
        <ChevronRight size={17} aria-hidden />
      </button>
    </div>
    {expanded && parts}
  </>;
}

function Milestones({ board, months, go }) {
  const { reviews, leanV3 } = board;
  const ladder = leanV3?.salesLadder;
  const nextGoal = reviews.stepReached || !reviews.stepThresholdCount ? reviews.monthlyCapCount : reviews.stepThresholdCount;
  const pending = ladder?.hasLadderEvents === false;
  const active = pilotEnabled(ladder);
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-ui-title">My milestones</strong><span className="text-ink-secondary">As of {dayLabel(board.asOf)}</span>
    </div>
    <div className="grid gap-3 lg:grid-cols-3">
      <Milestone title="Commission" icon={TrendingUp} value={pending ? null : ladder?.effectivePlans90d} goal={nextPlanGoal(ladder)}
        note={ladder ? `90 days · ${active ? 'Pilot active' : 'Pilot preview'}` : 'View my sales'}
        detail={pending ? 'Awaiting verified plans' : ladder && nextPlanLabel(ladder)} onClick={() => go('Sales')} />
      <Milestone title="Review bonus" icon={Star} value={reviews.countedCount} goal={nextGoal}
        note="Confirmed this month" detail={reviews.stepReached ? 'Higher rate reached' : reviews.stepThresholdCount && `Rate changes at ${reviews.stepThresholdCount} reviews`} onClick={() => go('Reviews')} />
      <Milestone title="My bonuses" icon={Gift} value={months} goal={months > 3 ? null : 3}
        note="Gold streak" detail="Season and anniversaries" onClick={() => go('Bonuses')} />
    </div>
  </>;
}

function ShiftProgress({ board, months }) {
  const { leanV3, reviews } = board;
  const rings = leanV3?.dailyRings;
  const sparkle = rings?.clockStatus === 'clocked_in' && rings.drivingNow === false &&
    !rings.pausedAtClockOut && (months >= 3 || reviews.stepReached);
  return <>
    {sparkle && <strong className="personal-spark"><Star size={20} aria-hidden />{months >= 3 ? 'Gold streak milestone reached' : 'Review milestone reached'}</strong>}
    <DailyRingsStrip dailyRings={rings} />
    <WeeklyPaceCard weeklyPace={leanV3?.weeklyPace} />
  </>;
}

// Each tab owns its disclosure. Changing tabs, months or accounts unmounts all pay details.
function RewardDetails({ board, section, months, notice, history, privateDetails }) {
  const { leanV3, reviews } = board;
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (!revealed) return;
    const hide = () => setRevealed(false);
    const timer = window.setTimeout(hide, 10000);
    window.addEventListener('blur', hide);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', hide);
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [revealed]);

  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-ui-title">{section === 'Sales' ? 'My commissions' : section}</strong>
      <Button type="button" variant="ghost" aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
        <Lock size={16} aria-hidden />{revealed ? 'Hide my amounts' : 'Show my amounts'}
      </Button>
    </div>
    {revealed && <span role="status">Amounts hide in 10 seconds. Payroll confirms final amounts.</span>}
    {section === 'Sales' && <>
      <Sales ladder={leanV3?.salesLadder} commission={board.commission} revealed={revealed} />
      {revealed && <FridayPayCard fridayPay={leanV3?.fridayPay} />}
    </>}
    {section === 'Reviews' && <Reviews reviews={reviews} notice={notice} revealed={revealed} />}
    {section === 'Bonuses' && <Bonuses board={board} months={months} revealed={revealed} history={history} privateDetails={privateDetails} />}
  </>;
}

export default function PersonalScorecard({ board, onMonthChange, parts, notice, history, privateDetails }) {
  const [section, setSection] = useState('Overview');
  const { monthly, streak } = board;
  // The service includes a tentative Gold month in currentGoldStreak.
  const months = monthly.status === 'closed' ? streak.currentGoldStreak : streak.consecutiveGoldPrior;
  return <section className="personal-score" aria-label={`Scoreboard for ${board.technician.name}`}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="m-0 text-ui-title font-semibold waves-heading">My scoreboard</h2>
      {board.availableMonths?.length > 0 && <Select aria-label="Scoreboard month" value={board.month} onChange={e => onMonthChange(e.target.value)}>
        {board.availableMonths.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
      </Select>}
    </div>
    <div className="personal-nav" role="group" aria-label="Scoreboard views">
      {sections.map(key => <button type="button" key={key} aria-pressed={section === key} onClick={() => setSection(key)}>{key}</button>)}
    </div>
    {monthly.safetyCapped && <strong role="alert" className="text-alert-fg">Safety cap active: held at {monthly.score} (uncapped {monthly.uncappedScore})</strong>}
    {section === 'Overview' ? <>
      <ScoreSummary board={board} months={months} parts={parts} onBonuses={() => setSection('Bonuses')} />
      <Milestones board={board} months={months} go={setSection} />
      {board.isCurrentMonth && <ShiftProgress board={board} months={months} />}
    </> : <RewardDetails key={section} board={board} section={section} months={months}
      notice={notice} history={history} privateDetails={privateDetails} />}
  </section>;
}
