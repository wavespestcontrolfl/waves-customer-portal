import { useEffect, useState } from 'react';
import { ChevronRight, Lock, Star, TrendingUp, Trophy, Wallet } from 'lucide-react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Select } from '../ui/Select';
import { etDateString, formatETDate, formatETTime, isETToday } from '../../lib/timezone';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';
import { DailyRingsStrip, FridayPayCard, WeeklyPaceCard } from './TechLeanScoreboardCards';
import { GameCards, PerkPopup } from './ScoreboardGame';
import './personal-scorecard.css';

const sections = ['Overview', 'Sales', 'Reviews', 'Earnings'];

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

function nextPlanGoal(ladder) {
  return ladder?.plansToNextTier > 0 ? ladder.effectivePlans90d + ladder.plansToNextTier : null;
}

function nextPlanLabel(ladder) {
  const n = ladder.plansToNextTier;
  if (!ladder.nextTierLabel) return ladder.tier === 'top_producer' ? 'Highest plan count tier' : null;
  return `${n} ${n === 1 ? 'plan' : 'plans'} to ${ladder.nextTierLabel}`;
}

function PlanEstimate({ ladder }) {
  const rows = ladder.rateExamples;
  const next = ladder.hasLadderEvents ? ladder.effectivePlans90d + 1 : 1;
  const [count, setCount] = useState(next);
  const band = rows.find(row => row.maxPlans == null || row.maxPlans >= count);
  return <Card className="grid gap-3 p-4">
    <strong className="text-ui-title">Try a plan count</strong>
    <div className="flex items-center justify-between gap-2">
      <span>{count} qualifying {count === 1 ? 'plan' : 'plans'} in 90 days</span>
      <output aria-label="Estimated rate" className="text-2xl font-semibold">{band.appliedBps / 100}%</output>
    </div>
    <input className="personal-range" type="range" min="1" max={Math.max(next, rows.at(-1).minPlans)}
      aria-label="Plan count for estimate" value={count} onChange={event => setCount(Number(event.target.value))} />
    <span>Include the new sale in this estimate. Rates on earlier sales stay locked.</span>
  </Card>;
}

// The rungs, highest first, with the technician's own rung marked while tiers apply.
function SalesLadder({ ladder }) {
  const live = ladder.gateEnabled && ladder.qualityGateMet;
  const current = live && ladder.hasLadderEvents
    && ladder.rateExamples.find(row => row.maxPlans == null || row.maxPlans >= ladder.effectivePlans90d);
  return <Card className="grid gap-2 p-4" aria-label="Sales ladder">
    <strong className="text-ui-title">Sales ladder</strong>
    {!live && <span>For reference. The base rate applies now.</span>}
    {[...ladder.rateExamples].reverse().map(row => <div key={row.minPlans} className="personal-row" data-current={row === current}>
      <span>{row.label} · {row.minPlans}{row.maxPlans ? `–${row.maxPlans}` : '+'} plans{row === current && ' · You are here'}</span>
      <strong>{row.rateBps / 100}%</strong>
    </div>)}
  </Card>;
}

function rateNote(ladder) {
  if (!ladder.gateEnabled) return 'The flat rate applies until Waves activates higher tiers.';
  if (ladder.isNewHireGrace) return 'The new-hire grace period covers the quality requirement.';
  if (!ladder.qualityGateMet) return `The base rate applies. The prior month needs a quality score of ${ladder.qualityGateMinScore} or higher.`;
  return 'Your prior quality score qualifies you for higher rates.';
}

function Sales({ board }) {
  const ladder = board.leanV3.salesLadder;
  if (!ladder) return <Card className="p-4">Sales tier data is unavailable for this month.</Card>;
  const examples = ladder.rateExamples?.length > 0;
  const rateLabel = !ladder.gateEnabled ? 'Tiers off' : ladder.qualityGateMet ? 'Tiers active' : 'Base rate';
  return <>
    <div className="personal-hero">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Rate for eligible recurring plans</strong>
        {examples && <strong className="personal-medal">{rateLabel}</strong>}
      </div>
      <strong className="text-3xl">{ladder.effectiveRateBps == null ? 'Rate pending' : `${ladder.effectiveRateBps / 100}%`}</strong>
      {ladder.asOfDate && <span>As of {dayLabel(ladder.asOfDate)}</span>}
      {examples && <span>{rateNote(ladder)}</span>}
    </div>
    <div className="grid items-start gap-3 lg:grid-cols-2">
      <Card className="grid gap-3 p-4">
        {!ladder.hasLadderEvents ? <strong>Plan progress starts with your first verified sale.</strong> : <>
          <strong className="text-ui-title">{ladder.effectivePlans90d} qualifying plans in 90 days</strong>
          <Track value={ladder.effectivePlans90d} goal={nextPlanGoal(ladder) ?? ladder.effectivePlans90d} />
          <strong>{nextPlanLabel(ladder)}</strong>
          {ladder.earlyCancels90d > 0 && <span>Early cancellations excluded · {ladder.earlyCancels90d}</span>}
        </>}
        {examples && <>
          <strong className="personal-row">How commission works</strong>
          <span>Only verified sales you originate qualify. Office, phone, ad and web leads earn no commission.</span>
          <span>Recurring pest, mosquito, termite and rodent plans can earn higher rates. Lawn, tree and shrub, commercial and one-time sales stay at 5%.</span>
          <span>The rate locks at acceptance. You earn half after payment for the second visit. The other half requires an active plan at day 180. Each half requires employment at that milestone.</span>
          <span>One-time jobs pay after completion and payment.</span>
        </>}
      </Card>
      {examples && <div className="grid gap-3">
        <SalesLadder ladder={ladder} />
        {board.isCurrentMonth && <PlanEstimate ladder={ladder} />}
      </div>}
    </div>
  </>;
}

function Reviews({ reviews, revealed, notice }) {
  const { countedCount, paidCount, monthlyCapCount, stepThresholdCount } = reviews;
  return <>
    <div className="personal-hero">
      <strong>Verified Google reviews</strong>
      <strong className="text-3xl">{countedCount}</strong>
      <span>{paidCount} paid · {Math.max(0, countedCount - paidCount)} awaiting pay</span>
      {revealed && <strong>{centsToDollars(reviews.earnedCents)} in review bonuses</strong>}
    </div>
    <Card className="grid gap-3 p-4">
      <strong>How reviews count</strong>
      <span>Waves credits verified Google reviews once per customer. The review must match a visit or review request within 60 days.</span>
      <span>{monthlyCapCount ? `Monthly cap of ${monthlyCapCount}.` : 'No monthly cap.'} Waves pays review bonuses through payroll. Reviews do not affect your quality score.</span>
      {revealed && <strong className="personal-row">{centsToDollars(reviews.baseRateCents)} each
        {stepThresholdCount > 0 && ` · ${centsToDollars(reviews.stepAmountCents)} each at ${stepThresholdCount} reviews`}</strong>}
    </Card>
    {revealed && notice}
  </>;
}

function Earnings({ board, revealed, privateDetails }) {
  const { commission, reviews, leanV3 } = board;
  return <>
    <div className="personal-hero">
      <strong>Commission recorded in {commission.year}</strong>
      {revealed ? <>
        <strong className="text-3xl">{centsToDollars(commission.yearToDateCents)}</strong>
        <span>{centsToDollars(commission.paidCents)} paid · {centsToDollars(commission.unpaidCents)} open</span>
      </> : <span>Amounts are hidden. Open in private to see your totals and pay statements.</span>}
      <div className="flex flex-wrap justify-between gap-2 border-t border-current pt-3">
        <strong>{board.monthLabel} · {reviews.countedCount} verified {reviews.countedCount === 1 ? 'review' : 'reviews'}</strong>
        {revealed && <strong>{centsToDollars(reviews.earnedCents)}</strong>}
      </div>
    </div>
    {revealed && <>
      <span>Paychecks can include these amounts. A finalized check does not confirm a bank deposit.</span>
      <FridayPayCard fridayPay={leanV3.fridayPay} personal />
      {privateDetails}
    </>}
  </>;
}

function qualityGoal(monthly) {
  if (monthly.status === 'pre_hire') return 'Before your hire date';
  if (!monthly.complete) return 'Waiting for measured work';
  if (monthly.safetyCapped || monthly.status === 'closed') return null;
  if (monthly.score >= 90) return 'Month still open';
  const goal = monthly.score >= 80 ? 90 : 80;
  const gap = Number((goal - monthly.score).toFixed(2));
  return `${gap} ${gap === 1 ? 'point' : 'points'} to ${goal === 90 ? 'Gold' : 'Silver'}`;
}

function ScoreSummary({ board, months, parts, history }) {
  const [expanded, setExpanded] = useState(false);
  const { monthly } = board;
  const closed = monthly.status === 'closed';
  const score = monthly.complete ? monthly.score : null;
  const tier = score == null ? 'Building' : ({ gold: 'Gold', silver: 'Silver' }[monthly.tier] || 'Building');
  const scores = board.streak.chips.filter(m => m.status === 'closed' && m.score != null).map(m => m.score);
  return <>
    <div className="personal-hero">
      <div className="flex items-center gap-4">
        <div className="personal-ring" role="img" aria-label={score == null ? 'Monthly score not yet available' : `Monthly score ${score} out of 100, ${tier}`}
          style={{ '--score': `${Math.max(0, Math.min(score ?? 0, 100))}%` }}>
          <strong>{score ?? '—'}</strong><span>of 100</span>
        </div>
        <div className="grid gap-1">
          <span>{board.monthLabel} · Quality</span>
          <strong className="personal-rank"><Trophy size={21} aria-hidden />{tier}</strong>
          <span>{closed ? 'Month closed' : qualityGoal(monthly)}</span>
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide' : 'Scores'}</button>
        </div>
      </div>
      {(months > 0 || scores.length > 0) && <div className="personal-streak">
        {months > 0 && <strong>{months} straight Gold {months === 1 ? 'month' : 'months'}</strong>}
        {scores.length > 0 && <span>Best closed score · {Math.max(...scores)} ({board.streak.chips[0].label}–{board.streak.chips.at(-1).label})</span>}
      </div>}
    </div>
    {expanded && <>
      {parts}
      <Card className="grid gap-3 p-4">
        <strong>Quality history</strong>
        {history}
        <span>Silver starts at 80 and Gold at 90. After the new-hire grace period, higher commission rates require a prior-month score of at least 80.</span>
      </Card>
    </>}
  </>;
}

function Milestones({ board, go }) {
  const { reviews, leanV3 } = board;
  const ladder = leanV3.salesLadder;
  const pending = ladder?.hasLadderEvents === false;
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-ui-title">My progress</strong><span className="text-ink-secondary">As of {dayLabel(board.asOf)}</span>
    </div>
    <div className="grid gap-3 lg:grid-cols-3">
      <Milestone title="My earnings" icon={Wallet} note="Private pay statements" onClick={() => go('Earnings')} />
      <Milestone title="Commission" icon={TrendingUp} value={pending ? null : ladder?.effectivePlans90d} goal={nextPlanGoal(ladder)}
        note={ladder ? `90 days · ${ladder.gateEnabled && ladder.qualityGateMet ? 'Tiered rate' : 'Flat rate'}` : 'View my sales'}
        detail={pending ? 'Awaiting verified plans' : ladder && nextPlanLabel(ladder)} onClick={() => go('Sales')} />
      <Milestone title="Review bonus" icon={Star} value={reviews.countedCount}
        note="Verified this month" onClick={() => go('Reviews')} />
    </div>
  </>;
}

// Each tab owns its disclosure. Changing tabs, months or accounts unmounts all pay details.
function RewardDetails({ board, section, notice, privateDetails }) {
  const { reviews } = board;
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

  if (section === 'Sales') return <Sales board={board} />;
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-ui-title">{section}</strong>
      <Button type="button" variant={revealed ? 'ghost' : 'primary'} aria-pressed={revealed} onClick={() => setRevealed(!revealed)}>
        <Lock size={16} aria-hidden />{revealed ? 'Hide' : 'Amounts'}
      </Button>
    </div>
    {revealed && <span role="status">Amounts hide in 10 seconds. Payroll confirms final amounts.</span>}
    {section === 'Reviews' && <Reviews reviews={reviews} notice={notice} revealed={revealed} />}
    {section === 'Earnings' && <Earnings board={board} revealed={revealed} privateDetails={privateDetails} />}
  </>;
}

// "Good morning, Matt" in Eastern time; no name on file gives the greeting alone (owner 2026-12-21).
export function scoreboardGreeting(name, now = new Date()) {
  const hour = Number(now.toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }));
  const first = String(name || '').trim().split(/\s+/)[0];
  const words = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return first && !first.includes('@') ? `${words}, ${first}` : words;
}

const TIMER_COPY = {
  job: ['a job timer has been open', 'End it when the job is done.'],
  drive: ['a drive timer has been open', 'It clears when the drive ends.'],
  break: ['a break has been open', 'End it when your break is over.'],
};
const PAUSE_COPY = {
  stop: 'Scoreboard paused: one of your stops is marked en route or on site. Check back when it is closed.',
  driving: 'Scoreboard paused: your status shows you driving. Check back when parked.',
  truck: 'Scoreboard paused: your truck was moving in the last 10 minutes. Check back when parked.',
};

// An older server sends no reason, so the general line stays as the fallback.
function pauseLine(reason) {
  const timer = TIMER_COPY[reason?.kind];
  if (!timer) return PAUSE_COPY[reason?.kind] || 'Scoreboard paused. Check back when parked and between visits or after your shift.';
  const since = new Date(reason.since);
  const day = isETToday(etDateString(since)) ? '' : `${formatETDate(since, { month: 'short', day: 'numeric' })}, `;
  return `Scoreboard paused: ${timer[0]} since ${day}${formatETTime(since)}. ${timer[1]}`;
}

export default function PersonalScorecard({ board, onMonthChange, onRefresh, parts, notice, history, privateDetails }) {
  const [section, setSection] = useState('Overview');
  const { monthly, streak, leanV3 } = board;
  if (leanV3?.fieldPaused !== false) {
    return <section aria-label={`Scoreboard for ${board.technician.name}`}>
      <p className="mb-3 mt-0 text-ui-title font-semibold waves-heading">{scoreboardGreeting(board.technician.name)}</p>
      <Card className="p-4" role="status">{pauseLine(leanV3?.pauseReason)}</Card>
      <Button type="button" onClick={onRefresh} className="mt-3 w-full">Retry</Button>
    </section>;
  }
  // The service includes a tentative Gold month in currentGoldStreak.
  const months = monthly.status === 'closed' ? streak.currentGoldStreak : streak.consecutiveGoldPrior;
  return <section className="personal-score" aria-label={`Scoreboard for ${board.technician.name}`}>
    <p className="m-0 text-ui-title font-semibold waves-heading [overflow-wrap:anywhere]">{scoreboardGreeting(board.technician.name)}</p>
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
      <ScoreSummary board={board} months={months} parts={parts} history={history} />
      <GameCards game={board.game} ladder={leanV3.salesLadder} onPicked={onRefresh} />
      <Milestones board={board} go={setSection} />
      {board.isCurrentMonth && <div className="grid gap-3 lg:grid-cols-2">
        <DailyRingsStrip dailyRings={leanV3.dailyRings} />
        <WeeklyPaceCard weeklyPace={leanV3.weeklyPace} />
      </div>}
    </> : <RewardDetails key={section} board={board} section={section} notice={notice} privateDetails={privateDetails} />}
    {board.game?.perks[0] && <PerkPopup key={board.game.perks[0].id} perk={board.game.perks[0]} onClosed={onRefresh} />}
  </section>;
}
