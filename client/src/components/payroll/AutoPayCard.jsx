// admin-ui-standard: v1
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, buttonStyles } from '../ui/Button';
import { Card } from '../ui/Card';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { FormGrid, SwitchRow } from '../ui/FormParts';
import { Input } from '../ui/Input';
import { useUiDensity } from '../ui/UiSurface';
import { centsToDollars, shortDay } from './payrollFormat';

// Staff page, Pay, Runs: automatic paychecks (GATE_PAYROLL_AUTO_PAY, owner 2027-01-01). The portal sends last week's pay by
// itself; here the owner sees it the day before, holds or releases it, sets the limits and OKs where each person is paid.
// The server asks every rule again as it sends. `autoPay` comes with the list of pay runs; each change answers with a new one.

const people = count => `${count} ${count === 1 ? 'person' : 'people'}`;
const sumOf = checks => checks.reduce((sum, check) => sum + check.netCents, 0);

const withStatus = (week, status) => week.checks.filter(check => check.status === status);

// What happens to last week's pay. With nothing to say, only the title.
export function headline({ mode, stopped, problems, week }) {
  if (stopped) return 'Automatic pay is stopped';
  if (!week) return 'Automatic pay';
  const [left, out, unsure] = ['left', 'out', 'unsure'].map(status => withStatus(week, status));
  const amount = (list, verb = '') => `${centsToDollars(sumOf(list))} ${verb}to ${people(list.length)}`;
  if (week.held && left.length) return `You are holding ${amount(left)}`;
  if (problems.length) return 'Last week\'s pay needs you';
  if (unsure.length) return `Mercury did not confirm ${amount(unsure)}`;
  if (!left.length) return out.length ? `${amount(out)} is on its way` : 'Automatic pay';
  if (mode === 'shadow') return `Test run: ${amount(left, 'would go ')} ${shortDay(week.sendOn)}`;
  return week.noticed ? `${amount(left, 'goes ')} ${shortDay(week.sendOn)}` : 'Last week\'s pay';
}

// Runs one change, shows its error, and hands the new screen up. Refused because something moved: what is true now is read first.
function useChange(call, onChanged) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = async (path, method, body) => {
    setBusy(true); setError('');
    try {
      const data = await call(path, { method, body });
      if (data.autoPay) onChanged(data.autoPay);
      return data;
    } catch (failure) {
      if ([404, 409].includes(failure.status)) await call('/runs').then(data => onChanged(data.autoPay), () => {});
      setError(failure.message); return null;
    } finally { setBusy(false); }
  };
  return { busy, error, setError, change };
}

const ErrorLine = ({ children }) => (children ? <p role="alert" className="m-0 text-ui-caption text-alert-fg">{children}</p> : null);

function SettingsDialog({ call, autoPay, onChanged, onClose }) {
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
          <Field label="Most per paycheck ($)"><Input inputMode="decimal" autoComplete="off" value={check} onChange={event => setCheck(event.target.value)} /></Field>
          <Field label="Most per week ($)"><Input inputMode="decimal" autoComplete="off" value={week} onChange={event => setWeek(event.target.value)} /></Field>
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

// Release and Approve close after the answer, also a refusal: it shows on the card, beside the numbers of now.
function ReleaseDialog({ week, mode, busy, change, onClose }) {
  const left = withStatus(week, 'left');
  const release = async () => { await change(`/auto-pay/weeks/${week.weekStart}/release`, 'POST', { token: week.token }); onClose(); };
  return <Dialog open onClose={onClose} size="sm">
    <DialogHeader onClose={onClose}><DialogTitle>Release {centsToDollars(sumOf(left))} to {people(left.length)}?</DialogTitle></DialogHeader>
    <DialogBody>
      <p className="m-0">{mode === 'shadow' ? 'This is a test run, so nothing is sent.' : 'Once it goes out, it cannot be taken back.'}</p>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
      <Button disabled={busy} onClick={release}>Release</Button>
    </DialogFooter>
  </Dialog>;
}

function PayeeDialog({ person, payee, busy, change, onClose }) {
  const approve = async () => { await change(`/auto-pay/payees/${person.technicianId}/ok`, 'POST', { token: payee.token }); onClose(); };
  return <Dialog open onClose={onClose} size="sm">
    <DialogHeader onClose={onClose}><DialogTitle>Approve {person.name}&apos;s bank account?</DialogTitle></DialogHeader>
    <DialogBody className="[overflow-wrap:anywhere]">
      <p className="m-0">Mercury pays <strong>{payee.mercuryName}</strong>. Look at the account number in Mercury first.</p>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
      <Button disabled={busy} onClick={approve}>Approve</Button>
    </DialogFooter>
  </Dialog>;
}

const STATUS = { none: '', paper: ', paid by check', out: ', sent', unsure: ', not confirmed by Mercury', hand: ', you pay by hand', left: '' };

function Checks({ checks }) {
  if (!checks.length) return null;
  const allOut = checks.every(check => check.status === 'out'); // the title says it already
  return <ul className="m-0 list-none p-0" aria-label="Last week's pay">
    {checks.map(check => <li key={check.technicianId} className="flex items-center justify-between gap-4 border-b border-hairline border-zinc-200 py-3 last:border-b-0">
      <span><strong className="font-medium">{check.name}</strong><span className="block text-ui-caption text-ink-secondary">{Number(check.hours)} hours{allOut ? '' : STATUS[check.status]}</span></span>
      <span className="shrink-0 font-medium tabular-nums">{centsToDollars(check.netCents)}</span>
    </li>)}
  </ul>;
}

// What stops pay, each with the button that opens the place to fix it. Someone new shows before their first pay needs it.
const needsOf = ({ problems, payees }) => [
  ...problems,
  ...payees.filter(({ technicianId }) => !problems.some(({ key }) => key === `payee-${technicianId}`))
    .map(({ technicianId, name }) => ({ key: `payee-${technicianId}`, name, why: 'You have not approved this bank account.' })),
];

function Fix({ need, autoPay, busy, onReview, onOpenRun }) {
  const density = useUiDensity();
  const [kind] = need.key.split('-');
  const className = 'min-w-[88px] shrink-0';
  if (kind === 'hours') {
    return <Link className={buttonStyles({ density, className: `${className} no-underline` })} aria-label={`Open ${need.name}'s hours`}
      to={`/admin/timetracking?tab=approvals&weekStart=${autoPay.week.weekStart}`}>Open</Link>;
  }
  if (kind === 'blocked') return <Button className={className} aria-label={`Open ${need.name}'s paycheck`} onClick={() => onOpenRun(autoPay.week.runId)}>Open</Button>;
  const person = autoPay.payees.find(({ technicianId }) => need.key === `payee-${technicianId}`);
  return person ? <Button className={className} disabled={busy} aria-label={`Review ${person.name}'s bank account`} onClick={() => onReview(person)}>Review</Button> : null;
}

export default function AutoPayCard({ call, autoPay, onChanged, onOpenRun }) {
  const [dialog, setDialog] = useState(null);
  const { busy, error, setError, change } = useChange(call, onChanged);
  const payee = useChange(call, onChanged); // of its own: a slow Mercury never blocks Hold
  if (!autoPay) return null;
  const { week, mode } = autoPay;
  const needs = needsOf(autoPay);
  const close = () => setDialog(null);
  async function hold() {
    const data = await change(`/auto-pay/weeks/${week.weekStart}/hold`, 'POST');
    if (data?.alreadyOut) setError(`${people(data.alreadyOut)} may already have this pay. Nothing more goes out.`);
  }
  async function review(person) {
    const data = await payee.change(`/auto-pay/payees/${person.technicianId}`, 'GET');
    if (data) setDialog({ person, payee: data.payee });
  }
  return <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4 [overflow-wrap:anywhere]" aria-label="Automatic pay">
    <h2 className="m-0 text-ui-body font-medium">{headline(autoPay)}</h2>
    {needs.length > 0 && <ul className="m-0 grid list-none gap-2 p-0" aria-label="What stops this pay">
      {needs.map(need => <li key={need.key} className="flex items-center justify-between gap-4">
        <span className="min-w-0 text-alert-fg">{need.name ? <strong>{need.name}: </strong> : null}{need.why}</span>
        <Fix need={need} autoPay={autoPay} busy={payee.busy} onReview={review} onOpenRun={onOpenRun} />
      </li>)}
    </ul>}
    <ErrorLine>{payee.error}</ErrorLine>
    {week && <Checks checks={week.checks} />}
    <ErrorLine>{error}</ErrorLine>
    <div className="grid auto-cols-fr grid-flow-col gap-2 sm:w-fit sm:auto-cols-[minmax(88px,1fr)]">
      {week?.canHold && <Button disabled={busy} onClick={hold}>Hold</Button>}
      {week?.canRelease && <Button disabled={busy} onClick={() => setDialog({ release: true })}>Release</Button>}
      <Button onClick={() => setDialog({ settings: true })}>Settings</Button>
    </div>
    {dialog?.settings && <SettingsDialog call={call} onChanged={onChanged} onClose={close} autoPay={autoPay} />}
    {dialog?.release && week && <ReleaseDialog week={week} mode={mode} busy={busy} change={change} onClose={close} />}
    {dialog?.payee && <PayeeDialog person={dialog.person} payee={dialog.payee} busy={payee.busy} change={payee.change} onClose={close} />}
  </Card>;
}
