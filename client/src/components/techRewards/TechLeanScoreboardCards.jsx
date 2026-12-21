import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Star, Trophy } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Badge } from '../ui/Badge';
import { Card } from '../ui/Card';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import useTechScoreboard from '../../hooks/useTechScoreboard';
import useTechScoreboardAvailability from '../../hooks/useTechScoreboardAvailability';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';

const MINI_RADIUS = 22;
const MINI_CIRC = 2 * Math.PI * MINI_RADIUS;
const PACE_LABELS = { above_bar: 'Above bar', on_pace: 'On pace', building: 'Building week', off_shift: 'No shifts yet', not_configured: 'Pace not set' };
const PROOF_STATUS = { paid: 'Paid', offset_settled: 'Offset settled', refunded: 'Refund offset' };
export const LADDER_RUNGS = [
  { key: 'starter', label: 'Starter', range: '1–2', rate: '5%' },
  { key: 'builder', label: 'Builder', range: '3–5', rate: '7.5%' },
  { key: 'pro', label: 'Pro', range: '6–11', rate: '10%' },
  { key: 'closer', label: 'Closer', range: '12–23', rate: '12.5%' },
  { key: 'top_producer', label: 'Top Producer', range: '24+', rate: '15%' },
];
const fmtRate = (bps) => {
  const pct = Number(bps ?? 500) / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
};

function MiniRing({ label, ring, strokeClass, note }) {
  const pct = ring?.pct == null ? 0 : Math.max(0, Math.min(100, ring.pct));
  const countText = ring?.target > 0 ? `${ring.done}/${ring.target}` : (ring?.status === 'unmeasured' ? '—' : 'Ready');
  const aria = `${label} ring: ${ring?.target > 0 ? `${ring.done} of ${ring.target} (${pct}%)` : (ring?.status || 'ready')}`;
  return <div className="flex flex-col items-center gap-1 text-center waves-ring-ink">
    <svg width="60" height="60" viewBox="0 0 60 60" role="img" aria-label={aria}>
      <circle cx="30" cy="30" r={MINI_RADIUS} fill="none" className="waves-ring-track" strokeWidth="6" />
      {ring?.pct != null && <circle cx="30" cy="30" r={MINI_RADIUS} fill="none" className={strokeClass} strokeWidth="6" strokeLinecap="round" strokeDasharray={MINI_CIRC} strokeDashoffset={MINI_CIRC * (1 - pct / 100)} transform="rotate(-90 30 30)" />}
      <text x="30" y="34" textAnchor="middle" fill="currentColor" className="text-14 font-semibold">{countText}</text>
    </svg>
    <span className="text-14 font-medium text-ink-primary">{label}</span>
    {note && <span className="text-ui-caption text-ink-secondary">{note}</span>}
  </div>;
}

function clockBadgeLabel(dailyRings) {
  if (dailyRings.pausedAtClockOut) return { label: 'Paused at clock-out', tone: 'neutral' };
  if (dailyRings.clockStatus === 'off_duty') return { label: 'Off shift', tone: 'neutral' };
  return dailyRings.perfectDay ? { label: 'Perfect day', tone: 'strong' } : { label: 'On shift', tone: 'neutral' };
}

function ThreeRingsRow({ dailyRings, showSubNotes = true }) {
  const cancelNote = dailyRings.route?.cancelledExemptCount > 0 ? `${dailyRings.route.cancelledExemptCount} cancel exempt` : null;
  const qualityNote = showSubNotes && dailyRings.quality?.status === 'unmeasured' ? 'Unmeasured' : null;
  const careNote = showSubNotes && dailyRings.care?.status === 'owner_missing' ? 'Office check' : null;
  return <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 }}>
    <MiniRing label="Route" ring={dailyRings.route} strokeClass="waves-ring-ocean" note={cancelNote} />
    <MiniRing label="On time" ring={dailyRings.quality} strokeClass="waves-ring-quality" note={qualityNote} />
    <MiniRing label="Reports" ring={dailyRings.care} strokeClass="waves-ring-reports" note={careNote} />
  </div>;
}

export function DailyRingsStrip({ dailyRings }) {
  if (!dailyRings) return null;
  const badge = clockBadgeLabel(dailyRings);
  return <Card className="grid gap-3 p-4" aria-label="Today's daily rings">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="m-0 text-ui-title font-semibold waves-heading">Today&apos;s rings</h3><p className="m-0 text-ui-caption text-ink-secondary">{dailyRings.pausedAtClockOut ? 'Paused at clock-out — off-duty time is yours.' : 'Route stops, on-time arrival quality, and 2-hour reports.'}</p></div>
      <Badge tone={badge.tone}>{badge.label}</Badge>
    </div>
    <ThreeRingsRow dailyRings={dailyRings} />
  </Card>;
}

export function WeeklyPaceCard({ weeklyPace }) {
  if (!weeklyPace) return null;
  const fillPct = weeklyPace.pacePct == null ? 0 : Math.min(100, weeklyPace.pacePct);
  const label = PACE_LABELS[weeklyPace.paceBand] || 'Building week';
  const barWords = weeklyPace.barType === 'weekly' ? 'weekly bar' : `${weeklyPace.barShifts}-shift bar`;
  return <Card className="grid gap-3 p-4" aria-label="Planned-week pace">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="m-0 text-ui-title font-semibold waves-heading">Planned-week pace</h3><p className="m-0 text-ui-caption text-ink-secondary">
        {weeklyPace.weekStart && weeklyPace.weekEnd ? `${dayLabel(weeklyPace.weekStart)} – ${dayLabel(weeklyPace.weekEnd)}` : 'Current pay week'}
        {weeklyPace.configured ? ` · ${weeklyPace.shiftsWorked} ${weeklyPace.shiftsWorked === 1 ? 'shift' : 'shifts'} worked (${barWords})` : ''}
      </p></div>
      <div className="flex flex-wrap items-center gap-2">{weeklyPace.fourDayBarProtected && <Badge tone="strong">4-shift bar protected</Badge>}<Badge tone={weeklyPace.aboveBar ? 'strong' : 'neutral'}>{label}</Badge></div>
    </div>
    {weeklyPace.configured ? <div className="grid gap-1.5">
      <div className="h-2.5 w-full overflow-hidden waves-progress-track" role="progressbar" aria-label="Weekly pace progress" aria-valuenow={fillPct} aria-valuemin={0} aria-valuemax={100}><div className="h-full waves-progress-fill" style={{ width: `${fillPct}%` }} /></div>
      <p className="m-0 text-ui-caption text-ink-secondary">{weeklyPace.pacePct != null ? `${weeklyPace.pacePct}% of weekly pace bar.` : 'Pace updates as shifts complete.'} Broad pace only — final route share settles on Friday payroll.</p>
    </div> : <p className="m-0 text-ui-caption text-ink-secondary">Weekly route pace appears once route-share settings are active on your profile.</p>}
  </Card>;
}

function ladderBadgeText(s) {
  const effective = fmtRate(s.effectiveRateBps);
  if (!s.gateEnabled) return `Shadow preview · ${effective} live`;
  if (s.pilotActive === false) return `Pilot ended · ${effective} flat`;
  if (s.qualityGateMet === false) return `Quality floor · ${effective}`;
  return `Pilot active · ${s.tierLabel} ${effective}`;
}

function ladderSummaryLine(s) {
  if (!s.gateEnabled && s.hasLadderEvents === false) return `Shadow ladder activates when the Dynamic Sales Ladder turns on; flat ${fmtRate(s.effectiveRateBps)} currently pays.`;
  const parts = [`${s.activePlans90d} active`, s.earlyCancels90d > 0 ? `${s.earlyCancels90d} early cancel excluded` : '', s.exemptCancels90d > 0 ? `${s.exemptCancels90d} move/sale exempt` : ''].filter(Boolean);
  const next = s.nextTierLabel ? `${s.plansToNextTier} more recurring ${s.plansToNextTier === 1 ? 'plan' : 'plans'} to ${s.nextTierLabel} (${fmtRate(s.nextTierRateBps)}).` : 'Top Producer tier (15%) reached on Pest, Mosquito, Termite & Rodent plans.';
  return `${s.effectivePlans90d} effective plans (${parts.join(', ')}) · ${next}`;
}

export function ladderPrepayLine(s) {
  return [
    s.prepayAwaitingVisit2Cents > 0 ? `Annual prepay awaiting Visit #2: ${centsToDollars(s.prepayAwaitingVisit2Cents)}.` : '',
    s.pendingRefundOffsetCents > 0 ? `Refund offset carried to future origination commissions only: ${centsToDollars(s.pendingRefundOffsetCents)}.` : '',
  ].filter(Boolean).join(' ');
}

export function SalesLadderCard({ salesLadder }) {
  if (!salesLadder) return null;
  const showShadowEmpty = !salesLadder.gateEnabled && salesLadder.hasLadderEvents === false;
  const prepayLine = ladderPrepayLine(salesLadder);
  return <Card className="grid gap-3 p-4" aria-label="Dynamic sales ladder">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="m-0 text-ui-title font-semibold waves-heading">Dynamic sales ladder (rolling 90 days)</h3><p className="m-0 text-ui-caption text-ink-secondary">{ladderSummaryLine(salesLadder)}</p></div>
      <Badge tone={salesLadder.gateEnabled && salesLadder.pilotActive !== false ? 'strong' : 'neutral'}>{ladderBadgeText(salesLadder)}</Badge>
    </div>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">{LADDER_RUNGS.map((rung) => {
      const active = salesLadder.tier === rung.key && !showShadowEmpty;
      return <div key={rung.key} className={`grid gap-0.5 rounded-lg px-3 py-2 ${active ? 'waves-pill-selected' : 'waves-surface-tile text-ink-primary'}`}>
        <span className="text-14 font-semibold">{rung.label} · {rung.rate}</span><span className={`text-14 ${active ? '' : 'text-ink-secondary'}`}>{rung.range} plans</span>
      </div>;
    })}</div>
    {salesLadder.qualityGateMet === false && <p className="m-0 text-ui-caption font-medium text-alert-fg">Prior month scored below {salesLadder.qualityGateMinScore}: new sales earn the 5% Starter floor until monthly score returns to {salesLadder.qualityGateMinScore}+.</p>}
    {prepayLine && <p className="m-0 text-ui-caption text-ink-secondary">{prepayLine}</p>}
    <p className="m-0 text-ui-caption text-ink-secondary">Zero cliff from dollar 1 · Pest, Mosquito, Termite &amp; Rodent up to 15% · Lawn, tree &amp; shrub, commercial &amp; one-time 5% flat.{!salesLadder.gateEnabled ? ` Flat ${fmtRate(salesLadder.effectiveRateBps)} pays until ladder activation.` : ''}</p>
  </Card>;
}

const PayMetric = ({ label, value, note }) => <div className="grid gap-1 waves-surface-tile p-3"><span className="text-ui-caption text-ink-secondary">{label}</span><span className="text-ui-title font-semibold text-ink-primary u-nums">{value}</span><span className="text-ui-caption text-ink-secondary">{note}</span></div>;

export function FridayPayCard({ fridayPay }) {
  if (!fridayPay) return null;
  const check = fridayPay.latestCheck;
  const lines = fridayPay.ownSoldPlanLines || [];
  return <Card className="grid gap-3 p-4" aria-label="Paid-to-the-Cent Friday">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="m-0 text-ui-title font-semibold waves-heading">Paid-to-the-Cent Friday</h3><p className="m-0 text-ui-caption text-ink-secondary">{fridayPay.routeOpen ? 'Route open — today finalizes after route close and Friday payroll.' : 'Your latest finalized paycheck and commission proof for plans you sold.'}</p></div>
      {check && <Badge tone="strong">Payday {dayLabel(check.payDate)}</Badge>}
    </div>
    {check ? <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <PayMetric label="Net paycheck" value={centsToDollars(check.netCents)} note={`Gross ${centsToDollars(check.grossCents)}`} />
      <PayMetric label="Base + OT" value={centsToDollars(check.regularPayCents + check.overtimePayCents)} note={`Week of ${dayLabel(check.weekStart)}`} />
      <PayMetric label="Commission + Reviews" value={centsToDollars(check.commissionCents + check.reviewBonusCents)} note={`${centsToDollars(check.commissionCents)} comm · ${centsToDollars(check.reviewBonusCents)} rev`} />
      <PayMetric label="Route share + Rewards" value={centsToDollars(check.productionShareCents + check.techRewardsCents)} note="Confirmed on paycheck" />
    </div> : <p className="m-0 text-ui-caption text-ink-secondary">No finalized paycheck recorded yet.</p>}
    {lines.length > 0 && <div className="grid gap-2">
      <h4 className="m-0 text-ui-body font-medium">Your sold-plan commission proof</h4>
      <Table aria-label="Sold-plan commission proof">
        <THead><TR><TH>Date</TH><TH>Plan</TH><TH align="right">Rate</TH><TH align="right">Basis</TH><TH align="right">Commission</TH><TH>Status</TH></TR></THead>
        <TBody>{lines.map((line) => <TR key={line.id}>
          <TD>{dayLabel(line.paymentOn)}{line.basisType === 'milestone' ? ` · ${line.milestoneLabel || 'Milestone'}` : ''}</TD>
          <TD>{line.planLabel}</TD><TD nums align="right">{fmtRate(line.rateBps)}</TD>
          <TD nums align="right">{centsToDollars(line.countedCents)}{line.basisType === 'milestone' ? ' (plan)' : ''}</TD><TD nums align="right">{centsToDollars(line.commissionCents)}</TD>
          <TD><Badge tone={line.status === 'paid' || line.status === 'offset_settled' ? 'strong' : 'neutral'}>{PROOF_STATUS[line.status] || 'Open'}</Badge></TD>
        </TR>)}</TBody>
      </Table>
    </div>}
  </Card>;
}

function TodayScoreLink({ score, href }) {
  const header = document.getElementById('tech-today-score');
  if (!header) return null;
  return createPortal(
    <Link to={href} aria-label="My scoreboard" className="flex h-11 items-center gap-1 rounded-lg px-2 text-14 font-semibold no-underline"
      style={{ background: 'var(--waves-gold-ink)', color: 'white' }}>
      <Trophy size={16} aria-hidden />{score ?? '—'}
    </Link>, header);
}

function FieldCounts({ board, salesLadder }) {
  const streak = board.streak?.consecutiveGoldPrior;
  const { reviews } = board;
  return (
    <div className="flex flex-wrap items-center justify-evenly gap-2 p-2 text-14 font-semibold"
      style={{ color: 'white', background: 'var(--waves-gold-ink)' }}>
      {streak != null && <span className="flex items-center gap-1"><Star size={14} fill="currentColor" aria-hidden />{streak}× Gold</span>}
      {salesLadder && <span>{salesLadder.hasLadderEvents === false ? 'Plans pending' : `${salesLadder.effectivePlans90d} plans`}</span>}
      {reviews && <span>{reviews.count} reviews</span>}
    </div>
  );
}

// The field summary contains counts only. Keep it quiet while traveling or off shift.
export function TechFieldWinCard({ leanV3, board = {}, compact, scoreboardHref = '/admin/timetracking?tab=scoreboard' }) {
  if (!leanV3?.dailyRings) return null;
  const { dailyRings, salesLadder } = leanV3;
  const paused = compact || dailyRings.drivingNow !== false || dailyRings.pausedAtClockOut || dailyRings.clockStatus !== 'clocked_in';
  const score = board.monthly?.complete ? board.monthly.score : null;
  return <section className="tf-card mt-3" aria-label="Today's win card">
    {dailyRings.drivingNow === false && <TodayScoreLink score={score} href={scoreboardHref} />}
    <Link to={scoreboardHref} aria-label="Full scoreboard" className="tf-card-top tf-card-top--next"
      style={{ justifyContent: 'space-between', textDecoration: 'none', textTransform: 'none', letterSpacing: 0, minHeight: 44 }}>
      <span>My scoreboard · {dailyRings.drivingNow ? 'Driving' : clockBadgeLabel(dailyRings).label}</span>
      <strong>{score != null ? `${score}/100` : 'View'} →</strong>
    </Link>
    {!paused && <>
      <div className="tf-card-main"><ThreeRingsRow dailyRings={dailyRings} showSubNotes={false} /></div>
      <FieldCounts board={board} salesLadder={salesLadder} />
    </>}
  </section>;
}

export function LeanScoreboardTopCards({ scoreboard }) {
  const leanV3 = scoreboard?.leanV3;
  if (!leanV3) return null;
  const showToday = scoreboard.isCurrentMonth !== false;
  return <>{showToday && <DailyRingsStrip dailyRings={leanV3.dailyRings} />}{showToday && <WeeklyPaceCard weeklyPace={leanV3.weeklyPace} />}<SalesLadderCard salesLadder={leanV3.salesLadder} /></>;
}

function TechFieldWinCardLoader({ refreshKey = 0, compact }) {
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    const bump = () => { if (document.visibilityState !== 'hidden') setFocusTick((n) => n + 1); };
    window.addEventListener('focus', bump);
    window.addEventListener('waves:time-clock-changed', bump);
    document.addEventListener('visibilitychange', bump);
    return () => { window.removeEventListener('focus', bump); window.removeEventListener('waves:time-clock-changed', bump); document.removeEventListener('visibilitychange', bump); };
  }, []);
  const board = useTechScoreboard('', `${refreshKey}:${focusTick}`);
  return board.status === 'ready' && board.scoreboard?.leanV3?.dailyRings ? <TechFieldWinCard leanV3={board.scoreboard.leanV3} board={board.scoreboard} compact={compact} /> : null;
}

export function TechFieldWinCardSlot({ refreshKey = 0, compact }) {
  return useTechScoreboardAvailability().status === 'ready' ? <TechFieldWinCardLoader refreshKey={refreshKey} compact={compact} /> : null;
}
