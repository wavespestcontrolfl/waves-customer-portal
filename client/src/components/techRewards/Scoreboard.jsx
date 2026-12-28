// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Select } from '../ui/Select';
import { UiSurface } from '../ui/UiSurface';
import { adminFetch } from '../../lib/adminFetch';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import Earnings from '../../pages/admin/scoreboard/Earnings';
import Overview from '../../pages/admin/scoreboard/Overview';
import Reviews from '../../pages/admin/scoreboard/Reviews';
import Sales from '../../pages/admin/scoreboard/Sales';
import { CARD } from '../../pages/admin/scoreboard/words';
import { SendPerk } from './ScoreboardGame';
import SalesCheck from './SalesCheck';
import LadderStart from './LadderStart';
import TruckCare from './TruckCare';

// Tech Scorecard v2 (PR 8 of 8, owner rulings 2026-11-27 / 2026-11-28 Waterfall flat-cap lock).
// The owner's Scoreboard preview (admin only, not gated, with the "Waiting on you" panel). The technician's own is the
// Scoreboard tab of Schedule (pages/admin/ScoreboardPage.jsx, behind GATE_TECH_REWARDS_SCOREBOARD).
// Both are made of the same views, so a technician and the owner see the same thing. Commission names the customer.

const STAY_FALLBACKS = {
  no_hire_date: 'Hire date not on file',
  hire_date_invalid: 'Hire date needs correction',
  hired_future: 'Starts after hire date',
  all_complete: 'All milestones earned',
};
const SALE_STATUS = { paid: 'Paid', offset_settled: 'Offset settled', refunded: 'Refund offset' };

function stayRow(stayBonus) {
  if (!stayBonus || stayBonus.reason === 'retired') return null;
  if (stayBonus.reason) return { name: 'Stay bonus', note: STAY_FALLBACKS[stayBonus.reason] || STAY_FALLBACKS.all_complete };
  return { name: `${stayBonus.years}-year stay bonus`, note: `${stayBonus.status === 'due' ? 'Due' : 'Upcoming'} ${dayLabel(stayBonus.dueDate)}`, cents: stayBonus.amountCents };
}

function soldRow(line) {
  const half = line.basisType === 'milestone' && (line.milestoneLabel || 'Milestone');
  return {
    key: line.id, name: line.planLabel, cents: line.commissionCents,
    note: [dayLabel(line.paymentOn), half, `${line.rateBps / 100}%${line.mixedRate ? ' and 5%' : ''} of ${centsToDollars(line.countedCents)}`, SALE_STATUS[line.status] || 'Open'].filter(Boolean).join(' · '),
  };
}

const Part = ({ title, children }) => <section aria-label={title}>
  <h2 className="m-0 mb-3 text-20 font-semibold waves-heading">{title}</h2>
  {children}
</section>;

const MoneyRows = ({ title, rows }) => rows.length > 0 && <RowCard title={title} className={CARD}>
  {rows.map(row => <OpenRow key={row.key || row.name} name={row.name} note={row.note} value={row.cents != null && centsToDollars(row.cents)} />)}
</RowCard>;

// What only the owner sees: what a plan was sold for, commission still on its way, and the rewards payroll recorded.
function OwnerMoney({ board }) {
  const { moneyThisMonth, busySeason, stayBonus, leanV3 } = board;
  const ladder = leanV3?.salesLadder;
  const rewards = [
    moneyThisMonth.monthlyBonusPaid && { name: 'Monthly score bonus', cents: moneyThisMonth.monthlyBonusCents },
    busySeason.paidCents != null && { name: 'Busy-season prize', cents: busySeason.paidCents },
    stayRow(stayBonus),
  ].filter(Boolean);
  const coming = [
    { name: 'Waiting for the first two visits', cents: ladder?.prepayAwaitingVisit2Cents || 0 },
    { name: 'Refunds off future commission', cents: -(ladder?.pendingRefundOffsetCents || 0) },
  ].filter(({ cents }) => cents !== 0);
  const sold = (leanV3?.fridayPay?.ownSoldPlanLines || []).map(soldRow);
  if (!sold.length && !coming.length && !rewards.length) return null;
  return <Part title="Owner only">
    <div className="lg:columns-2 lg:gap-6">
      <MoneyRows title="Sold plans" rows={sold} />
      <MoneyRows title="Commission to come" rows={coming} />
      <MoneyRows title="Bonuses" rows={rewards} />
    </div>
  </Part>;
}

// The technician's own four views (pages/admin/scoreboard), one under another, then what only the owner sees.
export function ScoreboardView({ scoreboard, onMonthChange }) {
  const statement = `/admin/tech-rewards-scoreboard/${encodeURIComponent(scoreboard.technician.id)}/year-statement`;
  return <div className="grid gap-4" role="region" aria-label={`Scoreboard for ${scoreboard.technician.name}`}>
    {scoreboard.availableMonths?.length > 1 && <Field label="Month">
      <Select data-swipe-free value={scoreboard.month} onChange={event => onMonthChange(event.target.value)}>
        {scoreboard.availableMonths.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </Field>}
    <Part title="Overview"><Overview board={scoreboard} /></Part>
    <Part title="Earnings"><Earnings board={scoreboard} statementPath={statement} /></Part>
    <Part title="Sales"><Sales board={scoreboard} /></Part>
    <Part title="Reviews"><Reviews board={scoreboard} /></Part>
    <OwnerMoney board={scoreboard} />
  </div>;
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

  if (totalCount === 0) return null;
  return <Card className="grid gap-3 p-4" aria-label="Waiting on you">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="m-0 text-ui-title font-semibold waves-heading">Waiting on you</h3>
      <Badge tone="strong">{totalCount} open</Badge>
    </div>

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
          <Button type="button" disabled={busyId === item.id} onClick={() => onResolveTruckCheck(item.id, 'upheld')}>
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
            aria-pressed={item.choice === 'cash'}
            disabled={busyId === item.technicianId || item.choice === 'cash'}
            onClick={() => onSavePrizeChoice(item.technicianId, item.seasonYear, 'cash')}
          >
            $500 cash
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

// The ladder's start decides the rate a check locks, so saving it reloads the Sales card.
export function SalesCards({ onSaved }) {
  const [starts, setStarts] = useState(0);
  return <><SalesCheck onSaved={onSaved} refresh={starts} /><LadderStart onSaved={() => { setStarts(n => n + 1); onSaved?.(); }} /></>;
}

// Staff page, Pay > Rewards (admin only, works with the gate off).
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
    <SalesCards onSaved={() => setReloadTick(t => t + 1)} />
    <section className="grid gap-4" aria-label="Rewards">
      <Field label="Technician">
        <Select data-swipe-free value={technicianId} onChange={event => { setTechnicianId(event.target.value); setSelectedMonth(''); }} disabled={!technicians}>
          <option value="">Choose a technician</option>
          {(technicians || []).map(t => <option key={t.id} value={t.id}>{t.active === false ? `${t.name} (no longer active)` : t.name}</option>)}
        </Select>
      </Field>
      {notice && <p role="status" className="m-0 text-ui-caption text-ink-primary">{notice}</p>}
      {error && <p role="alert" className="m-0 text-ui-caption text-alert-fg">{error}</p>}
      {technicianId && !board && !error && <p role="status" className="m-0">Loading…</p>}
      {board?.game && <SendPerk key={`perks:${technicianId}`} technician={board.technician} perks={board.game.perks} onSent={() => { setNotice('Perk sent.'); setReloadTick(t => t + 1); }} />}
      {board && <TruckCare key={`truck:${technicianId}:${board.month}`} board={board} onSaved={() => setReloadTick(t => t + 1)} />}
      {board && <ScoreboardView key={`${board.technician.id}:${board.month}`} scoreboard={board} onMonthChange={setSelectedMonth} />}
    </section>
  </UiSurface>;
}
