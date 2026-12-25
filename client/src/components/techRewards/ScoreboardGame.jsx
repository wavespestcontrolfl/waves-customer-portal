import { useState } from 'react';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { adminFetch } from '../../lib/adminFetch';
import { dayLabel } from '../payroll/payrollFormat';

// The game half of the scoreboard (owner 2026-12-22): level, weekly challenge and perks, shared by the technician's
// board and the owner's preview. Points are for levels only, never pay, so no dollar figure appears here.

async function post(path, body) {
  const response = await adminFetch(path, { method: 'POST', body });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data;
}

const target = (challenge, value) => (challenge.unit === 'percent' ? `${value}%` : `${value} ${value === 1 ? 'review' : 'reviews'}`);
// For the technician's own board, pages/admin/scoreboard. `postScoreboard` throws in words that can be shown.
export { post as postScoreboard, target as challengeTarget };

const plural = (n, word) => `${n} ${n === 1 ? word : `${word}s`}`;

// The closest prize, by how much of the way there is done. Percent challenges are held, not reached, so they never lead.
export function nextWin(game, ladder) {
  const wins = [{ share: game.intoLevel / game.levelPoints, text: `${plural(game.levelPoints - game.intoLevel, 'point')} to Level ${game.level + 1}` }];
  if (ladder?.gateEnabled && ladder.hasLadderEvents && ladder.plansToNextTier > 0) {
    const goal = ladder.effectivePlans90d + ladder.plansToNextTier;
    wins.push({ share: ladder.effectivePlans90d / goal, text: `${plural(ladder.plansToNextTier, 'plan')} to ${ladder.nextTierLabel}` });
  }
  const { challenge } = game;
  const step = challenge?.unit === 'count' && [challenge.goal, challenge.stretch].find((mark) => challenge.progress < mark);
  if (step) wins.push({ share: challenge.progress / step, text: `${plural(step - challenge.progress, 'review')} to ${step === challenge.goal ? 'your weekly goal' : 'your stretch goal'}` });
  return wins.reduce((best, win) => (win.share > best.share ? win : best)).text;
}

function LevelCard({ game, ladder }) {
  const { pointValues: values } = game;
  return <Card className="grid gap-3 p-4" aria-label="Level">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="m-0 text-ui-title font-semibold waves-heading">Level {game.level}</h3>
      <span className="text-ink-secondary">{game.intoLevel.toLocaleString()} of {game.levelPoints.toLocaleString()} points</span>
    </div>
    <div className="h-2.5 w-full overflow-hidden waves-progress-track" role="progressbar" aria-label="Progress to the next level"
      aria-valuenow={game.intoLevel} aria-valuemin={0} aria-valuemax={game.levelPoints}>
      <div className="h-full waves-progress-fill" style={{ width: `${(game.intoLevel / game.levelPoints) * 100}%` }} />
    </div>
    <strong className="game-next">Next win: {nextWin(game, ladder)}</strong>
    <span className="text-ink-secondary">Review {values.review} · Recurring plan {values.plan}. Points are for levels, not pay.</span>
  </Card>;
}

// A percent can still slip before the week ends, so it reads "On track" rather than "Hit".
function Step({ label, points, challenge, mark }) {
  const hit = challenge.progress != null && challenge.progress >= mark;
  const hitWord = challenge.unit === 'percent' ? 'On track' : 'Hit';
  return <div className="game-step" data-hit={hit}>
    <span>{label} · {target(challenge, mark)}</span><strong>{hit && `${hitWord} · `}+{points}</strong>
  </div>;
}

function progressWords({ challenge, minMeasured }) {
  if (challenge.progress == null) return `Starts counting after ${minMeasured} stops.`;
  return `${target(challenge, challenge.progress)} so far`;
}

function PickedChallenge({ game }) {
  const { challenge, pointValues: values } = game;
  return <>
    <strong className="text-ui-title">{challenge.label}</strong>
    <span>{progressWords(game)}</span>
    <Step label="Goal" challenge={challenge} mark={challenge.goal} points={values.goal} />
    <Step label="Stretch" challenge={challenge} mark={challenge.stretch} points={values.stretch} />
    <span className="text-ink-secondary">Points land after {dayLabel(game.weekEnd)}.</span>
  </>;
}

function ChallengePicker({ game, onPicked }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function pick(key) {
    setBusy(true); setError('');
    try { await post('/tech/rewards-scoreboard/challenge', { key }); onPicked(); }
    catch (failure) { setError(failure.message); setBusy(false); }
  }
  return <>
    <span>Pick one for the week. No penalty for missing it.</span>
    {game.options.map((option) => <div key={option.key} className="game-option">
      <div className="grid gap-1">
        <strong>{option.label}</strong>
        <span>Goal {target(option, option.goal)} · Stretch {target(option, option.stretch)}</span>
        {option.key === game.suggested && <span><Badge tone="strong">Your lowest score</Badge></span>}
      </div>
      <Button type="button" variant="primary" disabled={busy} aria-label={`Pick ${option.label}`} onClick={() => pick(option.key)}>Pick</Button>
    </div>)}
    {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
  </>;
}

function ChallengeCard({ game, onPicked }) {
  let body = <span>Not picked yet.</span>;
  if (game.challenge) body = <PickedChallenge game={game} />;
  else if (onPicked) body = <ChallengePicker game={game} onPicked={onPicked} />;
  return <Card className="grid gap-3 p-4" aria-label="Weekly challenge">
    <h3 className="m-0 text-ui-title font-semibold waves-heading">Weekly challenge</h3>
    {body}
    {game.lastWeek && <span className="game-last">Last week · {game.lastWeek.label} · {game.lastWeek.points > 0 ? `+${game.lastWeek.points}` : 'Missed'}</span>}
  </Card>;
}

// Without onPicked the challenge is read only (the owner's preview).
export function GameCards({ game, ladder, onPicked }) {
  if (!game) return null;
  return <div className="game-cards grid items-start gap-3 lg:grid-cols-2">
    <LevelCard game={game} ladder={ladder} />
    <ChallengeCard game={game} onPicked={onPicked} />
  </div>;
}

export function PerkPopup({ perk, onClosed }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function close() {
    if (busy) return;
    setBusy(true); setError('');
    try { await post(`/tech/rewards-scoreboard/perks/${encodeURIComponent(perk.id)}/seen`); onClosed(); }
    catch (failure) { setError(failure.message); setBusy(false); }
  }
  return <Dialog open size="sm" onClose={close}>
    <DialogHeader><DialogTitle>You earned a perk</DialogTitle></DialogHeader>
    <DialogBody className="grid gap-2">
      <strong className="text-ui-title [overflow-wrap:anywhere]">{perk.title}</strong>
      <span>A thank-you from Waves. It is separate from your pay.</span>
      {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
    </DialogBody>
    <DialogFooter><Button type="button" variant="primary" className="w-full" disabled={busy} onClick={close}>Thanks</Button></DialogFooter>
  </Dialog>;
}

export function SendPerk({ technician, perks, onSent }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await post(`/admin/tech-rewards-scoreboard/${encodeURIComponent(technician.id)}/perks`, { title });
      setTitle(''); onSent();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }
  return <Card className="grid gap-3 p-4" aria-label="Perks">
    <h3 className="m-0 text-ui-title font-semibold waves-heading">Perks</h3>
    <form className="grid gap-3" onSubmit={send}>
      <Field label="Perk" error={error} help="Pops up on their scoreboard. Cash and gift cards count as pay, so send those through payroll.">
        <Input value={title} maxLength={80} placeholder="Lunch is on Waves" onChange={(event) => setTitle(event.target.value)} />
      </Field>
      <Button type="submit" variant="primary" className="w-full" disabled={busy || !title.trim()}>Send</Button>
    </form>
    {perks.map((perk) => <div key={perk.id} className="flex items-center justify-between gap-2">
      <span className="[overflow-wrap:anywhere]">{perk.title}</span><Badge tone="neutral">{perk.seenAt ? 'Seen' : 'Not seen'}</Badge>
    </div>)}
  </Card>;
}
