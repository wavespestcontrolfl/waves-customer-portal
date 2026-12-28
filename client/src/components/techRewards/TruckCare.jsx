// admin-ui-standard: v1
import { useState } from 'react';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import { Button } from '../ui/Button';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { dayLabel } from '../payroll/payrollFormat';
import { etDateString } from '../../lib/timezone';
import { request } from './SalesCheck';

// Staff page, Pay > Rewards (owner 2026-12-28): the signed letter that puts truck care in a technician's score, and the
// truck tasks they missed, which the owner can take out of it.

const pathOf = ({ id }) => `/admin/tech-rewards-scoreboard/${encodeURIComponent(id)}/truck-care`;

function LetterDialog({ technician, saved, onClose, onSaved }) {
  const [form, setForm] = useState({ letter: saved?.letter || '', signedOn: saved?.signedOn || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = key => e => setForm(prev => ({ ...prev, [key]: e.target.value }));

  async function save() {
    setBusy(true); setError('');
    try { await request(pathOf(technician), { method: 'PUT', body: form }); onSaved(); }
    catch (failure) { setError(failure.message); setBusy(false); }
  }

  return <Dialog open onClose={onClose}>
    <DialogHeader onClose={onClose} closeDisabled={busy}><DialogTitle>Truck care</DialogTitle></DialogHeader>
    <DialogBody className="grid gap-4">
      <Field label="Letter name and version"><Input maxLength={60} autoComplete="off" value={form.letter} onChange={set('letter')} /></Field>
      <Field label="Signed on"><Input type="date" min="2026-12-28" max={etDateString()} value={form.signedOn} onChange={set('signedOn')} /></Field>
      <p className="m-0">Truck care becomes 15% of {technician.name}&apos;s score in the first full month after this day. A score under 80 lowers their commission.</p>
      {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
    </DialogBody>
    <DialogFooter>
      <Button variant="primary" disabled={busy || !form.letter.trim() || !form.signedOn} onClick={save}>Save</Button>
    </DialogFooter>
  </Dialog>;
}

export default function TruckCare({ board, onSaved }) {
  const { technician, truckCare: saved, monthly, asOf } = board;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const missed = (monthly.parts.find(({ key }) => key === 'truck')?.tasks || []).filter(({ state }) => state === 'missed');
  const counts = saved && saved.startsOn <= asOf;

  async function excuse(task) {
    setBusy(true); setError('');
    try { await request(`${pathOf(technician)}/excuse`, { method: 'POST', body: { task } }); onSaved(); }
    catch (failure) { setError(failure.message); setBusy(false); }
  }

  return <>
    <RowCard title="Truck care">
      <OpenRow
        name={saved ? `Counts from ${dayLabel(saved.startsOn)}` : 'Not in their score'}
        note={saved && `${saved.letter}, signed ${dayLabel(saved.signedOn)}`}
        action={!counts && <Button variant="primary" className="shrink-0" aria-label={saved ? 'Edit the signed letter' : 'Add the signed letter'} onClick={() => setOpen(true)}>{saved ? 'Edit' : 'Add'}</Button>}
      />
      {missed.map(({ key, label }) => <OpenRow key={key} name={label} note={<span className="text-alert-fg">Missed</span>}
        action={<Button variant="primary" className="shrink-0" disabled={busy} aria-label={`Excuse ${label}`} onClick={() => excuse(key)}>Excuse</Button>} />)}
    </RowCard>
    {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
    {open && <LetterDialog technician={technician} saved={saved} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); onSaved(); }} />}
  </>;
}
