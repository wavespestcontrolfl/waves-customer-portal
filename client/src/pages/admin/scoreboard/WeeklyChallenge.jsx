// admin-ui-standard: v1
// The week's challenge (owner 2026-12-22): one pick a week out of three, then how far it is. Missing it costs nothing.
// Only the technician picks: with no `onPicked`, the owner reads it.
import { useState } from 'react';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { challengeTarget, postScoreboard } from '../../../components/techRewards/ScoreboardGame';
import { ActionFeedback, Button } from '../../../components/ui';
import { formatETDateOnly } from '../../../lib/timezone';
import { CARD } from './words';

// A percent can still slip before the week ends, so it reads "On track" rather than "Hit".
function Step({ name, points, challenge, mark }) {
  const hit = challenge.progress != null && challenge.progress >= mark;
  return <OpenRow name={`${name} ${challengeTarget(challenge, mark)}`} note={hit && (challenge.unit === 'percent' ? 'On track' : 'Hit')} value={`+${points}`} />;
}

function Picked({ game }) {
  const { challenge, pointValues } = game;
  const started = challenge.progress != null;
  const ends = `Ends ${formatETDateOnly(game.weekEnd, { month: 'short', day: 'numeric' })}`;
  return (
    <>
      <OpenRow name={challenge.label} note={started ? ends : `Starts counting after ${game.minMeasured} stops. ${ends}`} value={started && challengeTarget(challenge, challenge.progress)} />
      <Step name="Goal" challenge={challenge} mark={challenge.goal} points={pointValues.goal} />
      <Step name="Stretch" challenge={challenge} mark={challenge.stretch} points={pointValues.stretch} />
    </>
  );
}

export default function WeeklyChallenge({ game, onPicked }) {
  const [picking, setPicking] = useState(null);
  const [error, setError] = useState('');
  const pick = async (key) => {
    setPicking(key); setError('');
    try { await postScoreboard('/tech/rewards-scoreboard/challenge', { key }); onPicked(); }
    catch (failure) { setError(failure.message); setPicking(null); }
  };
  const optionNote = (option) => [`Goal ${challengeTarget(option, option.goal)}`, `Stretch ${challengeTarget(option, option.stretch)}`, option.key === game.suggested && 'Your lowest score'].filter(Boolean).join(' · ');
  return (
    <div className={CARD}>
      <RowCard title="Weekly challenge">
        {game.challenge && <Picked game={game} />}
        {!onPicked && !game.challenge && <OpenRow name="Not picked yet" />}
        {onPicked && game.options.map((option) => (
          <OpenRow key={option.key} name={option.label} note={optionNote(option)} action={(
            <Button className="shrink-0" aria-label={`Pick ${option.label}`} loading={picking === option.key} disabled={Boolean(picking)} onClick={() => pick(option.key)}>Pick</Button>
          )} />
        ))}
        {game.lastWeek && <OpenRow name="Last week" note={game.lastWeek.label} value={game.lastWeek.points > 0 ? `+${game.lastWeek.points}` : 'Missed'} />}
      </RowCard>
      {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
    </div>
  );
}
