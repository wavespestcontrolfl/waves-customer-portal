import { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { dayLabel } from '../payroll/payrollFormat';
import { request } from './SalesCheck';

// Staff page, Pay > Rewards (owner 2026-12-24): the sales ladder's start date and the letter that told the technician.
// Saving turns nothing on; the ladder has its own switch.

const PATH = '/admin/tech-rewards-scoreboard/ladder-start';

function status({ startsOn, ladderOn }) {
  if (!startsOn) return ladderOn ? 'The ladder is switched on, but it waits for a start date.' : 'No start date yet.';
  return ladderOn ? 'The ladder is switched on.' : 'The ladder is still switched off.';
}

function StartDialog({ saved, onClose, onSaved }) {
  const [form, setForm] = useState({ startsOn: saved.startsOn || '', letter: saved.letter || '', givenOn: saved.givenOn || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = key => e => setForm(prev => ({ ...prev, [key]: e.target.value }));

  async function save() {
    setBusy(true); setError('');
    try { onSaved(await request(PATH, { method: 'PUT', body: form })); }
    catch (failure) { setError(failure.message); setBusy(false); }
  }

  return <Dialog open onClose={onClose}>
    <DialogHeader><DialogTitle>Sales ladder</DialogTitle></DialogHeader>
    <DialogBody className="grid gap-4">
      <Field label="Start date" help="Sales accepted before this day stay at 5%."><Input type="date" min="2027-01-01" disabled={saved.locked} value={form.startsOn} onChange={set('startsOn')} /></Field>
      {saved.locked && <p className="m-0">The start date cannot change. A sale from then on is already recorded.</p>}
      <Field label="Letter" help="Its name and version, such as Offer letter v12."><Input maxLength={60} autoComplete="off" value={form.letter} onChange={set('letter')} /></Field>
      <Field label="Given on" help="The day you gave the technician the letter."><Input type="date" value={form.givenOn} onChange={set('givenOn')} /></Field>
      <p className="m-0">Saving does not switch the ladder on.</p>
      {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
    </DialogBody>
    <DialogFooter>
      <Button variant="ghost" disabled={busy} onClick={onClose}>Close</Button>
      <Button variant="primary" disabled={busy || !form.startsOn || !form.letter.trim() || !form.givenOn} onClick={save}>Save</Button>
    </DialogFooter>
  </Dialog>;
}

export default function LadderStart({ onSaved }) {
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const load = useCallback(() => request(PATH).then(next => { setSaved(next); setError(''); }).catch(() => setError('Could not load the sales ladder.')), []);
  useEffect(() => { load(); }, [load]);

  if (!saved && !error) return null;
  return <Card className="grid gap-3 p-4" aria-label="Sales ladder start">
    <h3 className="m-0 text-ui-title font-semibold waves-heading">Sales ladder</h3>
    {error ? <><p role="alert" className="m-0 text-alert-fg">{error}</p><Button onClick={load}>Retry</Button></>
      : <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          {saved.startsOn && <span className="block font-medium">Starts {dayLabel(saved.startsOn)}</span>}
          {saved.letter && <span className="block text-ui-caption text-ink-secondary [overflow-wrap:anywhere]">{saved.letter}{saved.givenOn && `, given ${dayLabel(saved.givenOn)}`}</span>}
          <span className="block text-ui-caption text-ink-secondary">{status(saved)}</span>
        </div>
        <Button variant="primary" aria-label={`${saved.startsOn ? 'Edit' : 'Set'} the sales ladder start`} onClick={() => setOpen(true)}>{saved.startsOn ? 'Edit' : 'Set'}</Button>
      </div>}
    {open && <StartDialog saved={saved} onClose={() => setOpen(false)} onSaved={next => { setSaved(next); setOpen(false); onSaved?.(); }} />}
  </Card>;
}
