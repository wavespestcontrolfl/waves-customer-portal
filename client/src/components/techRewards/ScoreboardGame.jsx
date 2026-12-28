// admin-ui-standard: v1
import { useState } from 'react';
import { Badge } from '../ui/Badge';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { adminFetch } from '../../lib/adminFetch';

// The game half of the scoreboard (owner 2026-12-22): the next win and perks. The level and the weekly challenge are
// in pages/admin/scoreboard. Points are for levels only, never pay, so no dollar figure appears here.

async function post(path, body) {
  const response = await adminFetch(path, { method: 'POST', body });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'That did not save. Try again.');
  return data;
}

const target = (challenge, value) => (challenge.unit === 'percent' ? `${value}%` : `${value} ${value === 1 ? 'review' : 'reviews'}`);
// For the technician's own board, pages/admin/scoreboard. `postScoreboard` throws in words that can be shown.
export { post as postScoreboard, target as challengeTarget };

const plural = (n, word) => `${n.toLocaleString()} ${n === 1 ? word : `${word}s`}`;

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
      <Field label="Perk" error={error} help="Cash and gift cards count as pay. Send those through payroll.">
        <Input value={title} maxLength={80} placeholder="Lunch is on Waves" onChange={(event) => setTitle(event.target.value)} />
      </Field>
      <Button type="submit" variant="primary" className="w-full" disabled={busy || !title.trim()}>Send</Button>
    </form>
    {perks.map((perk) => <div key={perk.id} className="flex items-center justify-between gap-2">
      <span className="[overflow-wrap:anywhere]">{perk.title}</span><Badge tone="neutral">{perk.seenAt ? 'Seen' : 'Not seen'}</Badge>
    </div>)}
  </Card>;
}
