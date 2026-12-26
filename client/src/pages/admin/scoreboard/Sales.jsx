// admin-ui-standard: v1
// Scoreboard, Sales: the plans that count, the commission rate they earn, and the ladder. No customer or price is shown.
import SheetRows, { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { dayLabel } from '../../../components/payroll/payrollFormat';
import { CARD } from './words';

const percent = (bps) => `${bps / 100}%`;

function rateNote(ladder) {
  if (!ladder.gateEnabled) return 'The flat rate applies until Waves activates higher tiers.';
  if (ladder.isNewHireGrace) return 'The new-hire grace period covers the quality requirement.';
  if (!ladder.qualityGateMet) return `The base rate applies. The prior month needs a quality score of ${ladder.qualityGateMinScore} or higher.`;
  return 'Your prior quality score qualifies you for higher rates.';
}

function Plans({ ladder, current }) {
  const cancelled = ladder.earlyCancels90d;
  return (
    <RowCard title={current ? 'Last 90 days' : `90 days to ${dayLabel(ladder.asOfDate)}`} className={CARD}>
      {ladder.hasLadderEvents
        ? <OpenRow name="Qualifying plans" note={cancelled > 0 && `${cancelled} cancelled early, not counted`} value={String(ladder.effectivePlans90d)} />
        : <OpenRow name="Qualifying plans" note="Start with your first verified sale" />}
      {ladder.hasLadderEvents && ladder.plansToNextTier > 0 && <OpenRow name={`Plans to ${ladder.nextTierLabel}`} value={String(ladder.plansToNextTier)} />}
      <OpenRow name="Rate for eligible recurring plans" note={ladder.rateExamples?.length > 0 && rateNote(ladder)} value={ladder.effectiveRateBps == null ? 'Pending' : percent(ladder.effectiveRateBps)} />
    </RowCard>
  );
}

// Highest first. The technician's own rung is marked while the tiers apply.
function Ladder({ ladder }) {
  const live = ladder.gateEnabled && ladder.qualityGateMet;
  const own = live && ladder.hasLadderEvents && ladder.rateExamples.find(({ maxPlans }) => maxPlans == null || maxPlans >= ladder.effectivePlans90d);
  return (
    <RowCard title={live ? 'Sales ladder' : 'Sales ladder, for reference'} className={CARD}>
      {[...ladder.rateExamples].reverse().map((rung) => (
        <OpenRow key={rung.minPlans} name={rung.label} value={percent(rung.rateBps)}
          note={`${rung.minPlans}${rung.maxPlans ? `–${rung.maxPlans}` : '+'} plans${rung === own ? ' · You are here' : ''}`} />
      ))}
    </RowCard>
  );
}

export default function Sales({ board }) {
  const ladder = board.leanV3.salesLadder;
  if (!ladder) return <div className="text-ink-secondary">Sales tier data is unavailable for this month.</div>;
  if (!ladder.rateExamples?.length) return <Plans ladder={ladder} current={board.isCurrentMonth} />;
  return (
    <div className="lg:columns-2 lg:gap-6">
      <Plans ladder={ladder} current={board.isCurrentMonth} />
      <Ladder ladder={ladder} />
      <SheetRows title="How commission works" lines={[
        'Only verified sales you originate qualify. Office, phone, ad and web leads earn no commission.',
        'Recurring pest, mosquito, termite and rodent plans can earn higher rates. Lawn, tree and shrub, commercial and one-time sales stay at 5%.',
        'The rate locks at acceptance. You earn half after payment for the second visit. The other half requires an active plan at day 180. Each half requires employment at that milestone.',
        'One-time jobs pay after completion and payment.',
      ]} />
    </div>
  );
}
