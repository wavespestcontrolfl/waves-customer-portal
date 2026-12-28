// admin-ui-standard: v1
// Scoreboard, Overview: the day, the week, its challenge, the month's score and the level. What is not measured yet is left out.
import { useState } from 'react';
import { InfoSheet, OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { nextWin } from '../../../components/techRewards/ScoreboardGame';
import { formatETTime } from '../../../lib/timezone';
import WeeklyChallenge from './WeeklyChallenge';
import { CARD, TASK_WORDS, TIERS, fullPoints, scoreNote, scoreText } from './words';

// After clocking out the day's numbers stand still, so the heading says until when they count.
function Today({ rings }) {
  const { route, quality, care } = rings || {};
  const rows = [['Stops', route], ['On time', quality], ['Reports', care?.status === 'owner_missing' ? null : care]]
    .filter(([, ring]) => ring?.target > 0);
  if (!rows.length) return null;
  const when = rings.pausedAtClockOut && rings.pausedAt ? `Today until ${formatETTime(new Date(rings.pausedAt))}` : 'Today';
  return (
    <RowCard title={rings.perfectDay ? `${when}: a perfect day` : when} className={CARD}>
      {rows.map(([name, ring]) => (
        <OpenRow key={name} name={name} value={`${ring.done} of ${ring.target}`}
          note={ring.cancelledExemptCount > 0 && `${ring.cancelledExemptCount} cancelled, not counted`} />
      ))}
    </RowCard>
  );
}

const PACE = { above_bar: 'Above bar. Payroll confirms any production share.', on_pace: 'On pace' };

function Week({ pace }) {
  if (!pace?.configured || !pace.shiftsWorked) return null;
  return (
    <RowCard title="This week" className={CARD}>
      {pace.pacePct != null && <OpenRow name="Pace" note={PACE[pace.paceBand]} value={`${pace.pacePct}%`} />}
      <OpenRow name="Shifts" note={pace.fourDayBarProtected && '4-shift bar protected'} value={String(pace.shiftsWorked)} />
    </RowCard>
  );
}

// The months before the one on the page, newest first.
function ScoreSheet({ board, onClose }) {
  const before = board.streak.chips.filter(({ month, score }) => month !== board.month && score != null).reverse();
  return (
    <InfoSheet title="Score" onClose={onClose}>
      {before.length > 0 && (
        <RowCard title="Earlier months">
          {before.map(({ month, label, score, tier }) => <OpenRow key={month} name={label} note={TIERS[tier]} value={scoreText(score)} />)}
        </RowCard>
      )}
      <RowCard title="Levels">
        <OpenRow name="Gold" value="90 and up" />
        <OpenRow name="Silver" value="80 to 89.9" />
      </RowCard>
    </InfoSheet>
  );
}

function PartSheet({ part, onClose }) {
  return (
    <InfoSheet title={part.label} onClose={onClose}>
      <RowCard>
        {part.detail && <OpenRow name={part.detail} />}
        <OpenRow name="Goal" note={part.target} />
        <OpenRow name="Weight" value={`${part.weight}%`} />
      </RowCard>
      {part.tasks?.length > 0 && <RowCard title="This month">
        {part.tasks.map(({ key, label, state }) => <OpenRow key={key} name={label} value={TASK_WORDS[state]} />)}
      </RowCard>}
    </InfoSheet>
  );
}

function Month({ board }) {
  const [open, setOpen] = useState(null);
  const { monthly, streak } = board;
  const parts = (monthly.parts || []).filter(({ weight }) => weight > 0);
  const close = () => setOpen(null);
  // The service counts an open month that stands at Gold in currentGoldStreak.
  const gold = monthly.status === 'closed' ? streak.currentGoldStreak : streak.consecutiveGoldPrior;
  const note = <span className={monthly.safetyCapped ? 'text-alert-fg' : undefined}>{scoreNote(monthly)}</span>;
  return (
    <>
      <RowCard title={board.isCurrentMonth ? 'This month' : board.monthLabel} className={CARD}>
        <OpenRow name="Score" note={scoreNote(monthly) && note} value={monthly.complete && `${scoreText(monthly.score)} of 100`} onOpen={() => setOpen('score')} />
        {parts.map((part) => (
          <OpenRow key={part.key} name={part.label} note={fullPoints(part)} value={part.score != null && `${scoreText(part.score)}%`} onOpen={() => setOpen(part)} />
        ))}
        {gold > 0 && <OpenRow name="Gold months in a row" value={String(gold)} />}
      </RowCard>
      {open === 'score' && <ScoreSheet board={board} onClose={close} />}
      {open?.key && <PartSheet part={open} onClose={close} />}
    </>
  );
}

function Level({ game, ladder }) {
  return (
    <RowCard title={`Level ${game.level}`} className={CARD}>
      <OpenRow name="Points" note="For levels, not pay" value={`${game.intoLevel.toLocaleString()} of ${game.levelPoints.toLocaleString()}`} />
      <OpenRow name="Next win" value={nextWin(game, ladder)} />
      <OpenRow name="A review" value={`+${game.pointValues.review}`} />
      <OpenRow name="A recurring plan" value={`+${game.pointValues.plan}`} />
    </RowCard>
  );
}

export default function Overview({ board, onPicked }) {
  const { game, leanV3 } = board;
  return (
    <div className="lg:columns-2 lg:gap-6">
      <Today rings={leanV3.dailyRings} />
      <Week pace={leanV3.weeklyPace} />
      {game && <WeeklyChallenge game={game} onPicked={onPicked} />}
      <Month board={board} />
      {game && <Level game={game} ladder={leanV3.salesLadder} />}
    </div>
  );
}
