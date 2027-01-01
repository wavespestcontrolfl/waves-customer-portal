// admin-ui-standard: v1
import { useState } from 'react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { FormGrid, SwitchRow } from '../ui/FormParts';
import { Input } from '../ui/Input';
import { centsToDollars, shortDay } from './payrollFormat';

// Staff page, Pay, Runs: automatic paychecks (GATE_PAYROLL_AUTO_PAY, owner 2027-01-01). The portal sends last week's pay by
// itself; here the owner sees it the day before, holds or releases it, sets the limits and OKs where each person is paid.
// The server asks every rule again as it sends. `autoPay` comes with the list of pay runs; each change answers with a new one.

const people = count => `${count} ${count === 1 ? 'person' : 'people'}`;
const sumOf = checks => checks.reduce((sum, check) => sum + check.netCents, 0);

const withStatus = (week, status) => week.checks.filter(check => check.status === status);

// One sentence: what happens to last week's pay.
export function headline({ mode, stopped, problems, week }) {
  if (stopped) return 'Automatic pay is stopped';
  if (!week) return 'No pay is on its way';
  const [left, out, unsure] = ['left', 'out', 'unsure'].map(status => withStatus(week, status));
  const amount = (list, verb = '') => `${centsToDollars(sumOf(list))} ${verb}to ${people(list.length)}`;
  if (week.held && left.length) return `You are holding ${amount(left)}`;
  if (problems.length) return 'Last week\'s pay needs you';
  if (unsure.length) return `Mercury did not confirm ${amount(unsure)}`;
  if (!left.length) return out.length ? `${amount(out)} is on its way` : 'No pay is on its way';
  if (mode === 'shadow') return `Test run: ${amount(left, 'would go ')} ${shortDay(week.sendOn)}`;
  return week.noticed ? `${amount(left, 'goes ')} ${shortDay(week.sendOn)}` : 'Working out last week\'s pay';
}

// Runs one change, shows its error, and hands the new screen up.
function useChange(call, onChanged) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = async (path, method, body) => {
    setBusy(true); setError('');
    try {
      const data = await call(path, { method, body });
      if (data.autoPay) onChanged(data.autoPay);
      return data;
    } catch (failure) { setError(failure.message); return null; } finally { setBusy(false); }
  };
  return { busy, error, setError, change };
}

const ErrorLine = ({ children }) => (children ? <p role="alert" className="m-0 text-ui-caption text-alert-fg">{children}</p> : null);

function LimitsDialog({ call, autoPay, onChanged, onClose }) {
  const text = value => (value == null ? '' : String(value));
  const [check, setCheck] = useState(text(autoPay.limits.check));
  const [week, setWeek] = useState(text(autoPay.limits.week));
  const { busy, error, change } = useChange(call, onChanged);
  const [on, setOn] = useState(!autoPay.stopped);
  const switched = on === autoPay.stopped;
  const typed = check !== text(autoPay.limits.check) || week !== text(autoPay.limits.week);
  const number = value => value.replace(/[$,\s]/g, '');
  async function save(event) {
    event.preventDefault();
    const limits = typed ? { check: number(check), week: number(week) } : {};
    if (await change('/auto-pay/settings', 'PUT', { stopped: !on, ...limits })) onClose();
  }
  return <Dialog open onClose={onClose} size="sm">
    <form onSubmit={save} className="flex min-h-0 flex-col">
      <DialogHeader onClose={onClose}><DialogTitle>Automatic pay</DialogTitle></DialogHeader>
      <DialogBody className="grid gap-4">
        <SwitchRow label="Send pay by itself" checked={on} disabled={busy} onChange={setOn} />
        <FormGrid>
          <Field label="Most per paycheck ($)" required><Input inputMode="decimal" autoComplete="off" value={check} onChange={event => setCheck(event.target.value)} /></Field>
          <Field label="Most per week ($)" required><Input inputMode="decimal" autoComplete="off" value={week} onChange={event => setWeek(event.target.value)} /></Field>
        </FormGrid>
        <ErrorLine>{error}</ErrorLine>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || !(switched || typed) || (typed && !(check.trim() && week.trim()))}>Save</Button>
      </DialogFooter>
    </form>
  </Dialog>;
}

function ReleaseDialog({ call, week, mode, onChanged, onClose }) {
  const { busy, error, change } = useChange(call, onChanged);
  const left = withStatus(week, 'left');
  const release = async () => { if (await change(`/auto-pay/weeks/${week.weekStart}/release`, 'POST', { token: week.token })) onClose(); };
  return <Dialog open onClose={onClose} size="sm">
    <DialogHeader onClose={onClose}><DialogTitle>Release {centsToDollars(sumOf(left))} to {people(left.length)}?</DialogTitle></DialogHeader>
    <DialogBody className="grid gap-4">
      <p className="m-0">{mode === 'shadow' ? 'This is a test run, so nothing is sent.' : 'Once it goes out, it cannot be taken back.'}</p>
      <ErrorLine>{error}</ErrorLine>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
      <Button disabled={busy} onClick={release}>Release</Button>
    </DialogFooter>
  </Dialog>;
}

function PayeeDialog({ call, person, payee, onChanged, onClose }) {
  const { busy, error, change } = useChange(call, onChanged);
  const ok = async () => { if (await change(`/auto-pay/payees/${person.technicianId}/ok`, 'POST', { token: payee.token })) onClose(); };
  return <Dialog open onClose={onClose} size="sm">
    <DialogHeader onClose={onClose}><DialogTitle>Pay {person.name} here?</DialogTitle></DialogHeader>
    <DialogBody className="grid grid-cols-[minmax(0,1fr)] gap-4 [overflow-wrap:anywhere]">
      <p className="m-0">Mercury sends this pay to <strong>{payee.mercuryName}</strong>. Check the bank account in Mercury first.</p>
      <ErrorLine>{error}</ErrorLine>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
      <Button disabled={busy} onClick={ok}>OK</Button>
    </DialogFooter>
  </Dialog>;
}

const STATUS = { out: ', sent', unsure: ', not confirmed by Mercury', hand: ', you pay by hand', left: '' };

function Checks({ checks }) {
  if (!checks.length) return null;
  return <ul className="m-0 list-none p-0" aria-label="Last week's pay">
    {checks.map(check => <li key={check.technicianId} className="flex items-center justify-between gap-4 border-b border-hairline border-zinc-200 py-3 last:border-b-0">
      <span><strong className="font-medium">{check.name}</strong><span className="block text-ui-caption text-ink-secondary">{Number(check.hours)} hours{STATUS[check.status]}</span></span>
      <span className="shrink-0 font-medium tabular-nums">{centsToDollars(check.netCents)}</span>
    </li>)}
  </ul>;
}

export default function AutoPayCard({ call, autoPay, onChanged }) {
  const [dialog, setDialog] = useState(null);
  const { busy, error, setError, change } = useChange(call, onChanged);
  const payee = useChange(call, onChanged); // of its own: a slow Mercury never blocks Hold
  if (!autoPay) return null;
  const { week, payees, mode, problems } = autoPay;
  const close = () => setDialog(null);
  const props = { call, onChanged, onClose: close };
  async function hold() {
    const data = await change(`/auto-pay/weeks/${week.weekStart}/hold`, 'POST');
    if (data?.alreadyOut) setError(`${people(data.alreadyOut)} may already have this pay. Nothing more goes out.`);
  }
  async function check(person) {
    const data = await payee.change(`/auto-pay/payees/${person.technicianId}`, 'GET');
    if (data) setDialog({ person, payee: data.payee });
  }
  return <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 [overflow-wrap:anywhere]" aria-label="Automatic pay">
    <h2 className="m-0 text-ui-body font-medium">{headline(autoPay)}</h2>
    {problems.length > 0 && <ul className="m-0 grid list-none gap-2 p-0" aria-label="What stops this pay">
      {problems.map(({ key, name, why }) => <li key={key} className="text-alert-fg">{name ? <strong>{name}: </strong> : null}{why}</li>)}
    </ul>}
    {week && <Checks checks={week.checks} />}
    {payees.map(person => <div key={person.technicianId} className="flex items-center justify-between gap-4">
      <span>Where {person.name} is paid</span>
      <Button className="shrink-0" disabled={payee.busy} aria-label={`Check where ${person.name} is paid`} onClick={() => check(person)}>Check</Button>
    </div>)}
    <ErrorLine>{error}</ErrorLine>
    <ErrorLine>{payee.error}</ErrorLine>
    <div className="flex gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
      {week?.canHold && <Button disabled={busy} onClick={hold}>Hold</Button>}
      {week?.canRelease && <Button disabled={busy} onClick={() => setDialog({ release: true })}>Release</Button>}
      <Button onClick={() => setDialog({ limits: true })}>Limits</Button>
    </div>
    {dialog?.limits && <LimitsDialog {...props} autoPay={autoPay} />}
    {dialog?.release && week && <ReleaseDialog {...props} week={week} mode={mode} />}
    {dialog?.payee && <PayeeDialog {...props} person={dialog.person} payee={dialog.payee} />}
  </Card>;
}
