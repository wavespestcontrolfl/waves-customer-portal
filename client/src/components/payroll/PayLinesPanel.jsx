// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { ActionFeedback } from '../ui/ActionFeedback';
import { useConfirmDialog } from '../ui/ConfirmDialog';
import { Dialog, DialogBody, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import { addStaffCalendarDays } from '../../lib/staffTimeDate';
import { etStartOfWeek } from '../../lib/timezone';
import { centsToDollars, dayLabel, weekLabel } from './payrollFormat';

// Pay runs section, "Pay lines" (owner ruling 2026-10-29, dark behind
// GATE_PAYROLL_PAY_LINES). A review bonus, a commission, a health allowance or
// the HSA money Waves pays in: the next pay run that reaches the week pays it.
// With the gate off the server answers 404 and this panel renders nothing.

const KINDS = [
  { value: 'review_bonus', label: 'Review bonus' },
  { value: 'commission', label: 'Commission' },
  { value: 'health_allowance', label: 'Health allowance' },
  { value: 'hsa_employer', label: 'HSA from Waves' },
];
// The pay run works these out itself (Tech Rewards Plan): they show in the list and cannot be added or removed here.
const SYNCED_LABELS = {
  monthly_score_bonus: 'Monthly score bonus',
  season_top_prize: 'Busy-season top prize',
  stay_bonus: 'Stay bonus',
  season_bonus: 'Season bonus',
  december_gift: 'December gift',
};
const kindWord = kind => SYNCED_LABELS[kind] || (KINDS.find(k => k.value === kind) || { label: kind }).label;
const WEEK_CHOICES = 12;

// '46.15' -> 4615. Anything that is not dollars with at most 2 decimals -> null.
export function dollarsToCents(text) {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(text || '').trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0') || 0);
}

const blankForm = () => ({ technicianId: '', kind: 'review_bonus', amount: '', earnedWeekStart: '', coversFrom: '', coversTo: '', note: '' });

function spanWord(line) {
  return line.coversFrom ? `${dayLabel(line.coversFrom)} to ${dayLabel(line.coversTo)}` : 'Earned week only';
}

function LinesTable({ title, lines, onEdit, onRemove, busy }) {
  // A card for each pay line up to 1100px (payroll-records.css), the same table on wider screens.
  return <Table aria-label={title} layout="records" containerClassName="payroll-list-records">
    <THead><TR>
      <TH>Employee</TH><TH>Kind</TH><TH align="right">Amount</TH><TH>Week</TH><TH>Covers</TH><TH>Note</TH>
      {onRemove && <TH aria-label="Actions" />}
    </TR></THead>
    <TBody>
      {lines.map(line => <TR key={line.id}>
        <TD data-label="Employee">{line.name}</TD>
        <TD data-label="Kind">{kindWord(line.kind)}</TD>
        <TD nums align="right" data-label="Amount">{centsToDollars(line.amountCents)}</TD>
        <TD data-label="Week">{weekLabel(line.earnedWeekStart)}</TD>
        <TD data-label="Covers">{spanWord(line)}</TD>
        <TD data-label="Note">{line.note || null}</TD>
        {onRemove && <TD>
          {line.editable && <Button variant="ghost" disabled={busy} onClick={() => onEdit(line)} aria-label={`Edit ${kindWord(line.kind)} for ${line.name}`}>Edit</Button>}
          {!SYNCED_LABELS[line.kind] && <Button variant="ghost" disabled={busy} onClick={() => onRemove(line)} aria-label={`Remove ${kindWord(line.kind)} for ${line.name}`}>Remove</Button>}
        </TD>}
      </TR>)}
    </TBody>
  </Table>;
}

const formOf = line => ({
  technicianId: line.technicianId, kind: line.kind, amount: (line.amountCents / 100).toFixed(2), earnedWeekStart: line.earnedWeekStart,
  coversFrom: line.coversFrom || '', coversTo: line.coversTo || '', note: line.note || '',
});

// The fields of one pay line, for a new one and for a correction. A correction keeps its employee.
function PayLineForm({ line, technicians, weekStart, busy, onSubmit }) {
  const [form, setForm] = useState(() => (line ? formOf(line) : blankForm()));
  // The week the pay run is looking at and the weeks before it.
  // Pay that covers dates is earned in the week that holds the last of them, until the person picks one.
  const earned = form.earnedWeekStart || (form.coversTo ? etStartOfWeek(form.coversTo) : weekStart);
  const recent = Array.from({ length: WEEK_CHOICES }, (_, n) => addStaffCalendarDays(weekStart, -7 * n));
  const weeks = recent.includes(earned) ? recent : [earned, ...recent].sort().reverse();
  const set = key => event => setForm(prev => ({ ...prev, [key]: event.target.value }));
  const cents = dollarsToCents(form.amount);
  const spanStarted = Boolean(form.coversFrom || form.coversTo);
  const ready = form.technicianId && cents && cents > 0 && (!spanStarted || (form.coversFrom && form.coversTo));

  async function submit(event) {
    event.preventDefault();
    const saved = await onSubmit({
      kind: form.kind,
      ...(line ? {} : { technicianId: form.technicianId }),
      amountCents: cents,
      earnedWeekStart: earned,
      ...(spanStarted ? { coversFrom: form.coversFrom, coversTo: form.coversTo } : {}),
      ...(form.note.trim() ? { note: form.note.trim() } : {}),
    });
    if (saved && !line) setForm(blankForm());
  }

  return <form onSubmit={submit} className="grid gap-3 sm:grid-cols-3 sm:items-end" aria-label={line ? 'Edit pay line' : 'Add pay line'}>
    {!line && <Field label="Employee" required>
      <Select value={form.technicianId} onChange={set('technicianId')}>
        <option value="">Pick an employee</option>
        {technicians.map(tech => <option key={tech.id} value={tech.id}>
          {tech.employmentStatus === 'inactive' ? `${tech.name} (former employee)` : tech.name}
        </option>)}
      </Select>
    </Field>}
    <Field label="Kind" required>
      <Select value={form.kind} onChange={set('kind')}>
        {KINDS.map(kind => <option key={kind.value} value={kind.value}>{kind.label}</option>)}
      </Select>
    </Field>
    <Field label="Amount ($)" required>
      <Input inputMode="decimal" autoComplete="off" placeholder="30.00" value={form.amount} onChange={set('amount')} />
    </Field>
    <Field label="Earned in the week of" required>
      <Select value={earned} onChange={set('earnedWeekStart')}>
        {weeks.map(start => <option key={start} value={start}>{weekLabel(start)}</option>)}
      </Select>
    </Field>
    <Field label="Covers from">
      <Input type="date" value={form.coversFrom} onChange={set('coversFrom')} />
    </Field>
    <Field label="Covers to">
      <Input type="date" min={form.coversFrom || undefined} value={form.coversTo} onChange={set('coversTo')} />
    </Field>
    <Field label="Note" className="sm:col-span-2">
      <Input maxLength={500} autoComplete="off" value={form.note} onChange={set('note')} />
    </Field>
    <div><Button type="submit" disabled={busy || !ready}>{line ? 'Save' : 'Add pay line'}</Button></div>
  </form>;
}

export default function PayLinesPanel({ call, weekStart, refreshKey, onChanged }) {
  // null until the first answer; false when the server says the gate is off.
  const [enabled, setEnabled] = useState(null);
  const [technicians, setTechnicians] = useState([]);
  const [open, setOpen] = useState([]);
  const [paid, setPaid] = useState([]);
  const [editing, setEditing] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  // Only the newest load may write. A finalize or a void of another run starts a new load while an older one
  // can still be on its way: an old answer that arrives last would put a paid line back in the waiting list.
  const newestLoad = useRef(0);
  const load = useCallback(async () => {
    newestLoad.current += 1;
    const mine = newestLoad.current;
    const superseded = () => mine !== newestLoad.current;
    try {
      const openData = await call('/pay-lines?status=open');
      if (superseded()) return;
      setEnabled(true);
      setOpen(openData.payLines || []);
      setError('');
      // Every W-2 employee, one who has left too (a commission paid after the last day).
      const [paidData, techData] = await Promise.all([call('/pay-lines?status=paid'), call('/pay-lines/technicians')]);
      if (superseded()) return;
      setPaid((paidData.payLines || []).slice(0, 10));
      setTechnicians(techData.technicians || []);
    } catch (failure) {
      if (superseded()) return;
      if (failure.status === 404) { setEnabled(false); return; }
      // Fail closed: only a successful gated answer opens the panel.
      setError(failure.message);
    }
  }, [call]);
  // refreshKey changes when the open pay run is finalized or voided, which pays or reopens lines.
  useEffect(() => { load(); }, [load, refreshKey]);

  if (enabled === false) return null;
  if (enabled !== true) {
    if (!error) return null;
    return <div role="alert" className="flex flex-wrap items-center gap-2 text-ui-caption text-alert-fg">
      <span>Could not load pay lines: {error}</span>
      <Button type="button" size="sm" onClick={load}>Retry</Button>
    </div>;
  }

  // One write, then the lists as they are now. A refusal shows and answers false.
  async function write(path, options, done) {
    setBusy(true); setError(''); setMessage('');
    let saved = false;
    try {
      await call(path, options);
      saved = true;
      setMessage(done);
      setEditing(null);
      await load();
      if (onChanged) onChanged();
    } catch (failure) { setError(failure.message); }
    setBusy(false);
    return saved;
  }

  const startEdit = line => { setError(''); setEditing(line); };
  const stopEdit = () => { if (!busy) { setError(''); setEditing(null); } };
  async function remove(line) {
    const question = `Remove the ${centsToDollars(line.amountCents)} ${kindWord(line.kind).toLowerCase()} for ${line.name}?`;
    if (await confirm(question, { title: 'Remove pay line', confirmLabel: 'Remove' })) write(`/pay-lines/${line.id}`, { method: 'DELETE' }, 'Pay line removed.');
  }

  return <section className="grid grid-cols-[minmax(0,1fr)] gap-3" aria-label="Pay lines">
    <h3 className="m-0 text-ui-body font-medium">Pay lines</h3>
    {message && <p role="status" className="m-0 text-ui-caption text-zinc-900">{message}</p>}
    {error && !editing && <p role="alert" className="m-0 text-ui-caption text-alert-fg">{error}</p>}

    <Card className="p-4">
      <PayLineForm technicians={technicians} weekStart={weekStart} busy={busy} onSubmit={body => write('/pay-lines', { method: 'POST', body }, 'Pay line added. The next pay run that reaches the week pays it.')} />
    </Card>

    {open.length > 0 && <div className="grid gap-1">
      <h4 className="m-0 text-ui-body font-medium">Waiting for a pay run</h4>
      <LinesTable title="Pay lines waiting" lines={open} busy={busy} onEdit={startEdit} onRemove={remove} />
    </div>}
    {paid.length > 0 && <div className="grid gap-1">
      <h4 className="m-0 text-ui-body font-medium">Paid</h4>
      <LinesTable title="Pay lines paid" lines={paid} busy={busy} />
    </div>}
    {editing && <Dialog open onClose={stopEdit} size="md">
      <DialogHeader onClose={stopEdit} closeDisabled={busy}><DialogTitle>Edit pay line</DialogTitle></DialogHeader>
      <DialogBody className="grid gap-3">
        <p className="m-0 text-ui-body font-medium">{editing.name}</p>
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <PayLineForm line={editing} technicians={technicians} weekStart={weekStart} busy={busy} onSubmit={body => write(`/pay-lines/${editing.id}`, { method: 'PUT', body }, 'Pay line saved.')} />
      </DialogBody>
    </Dialog>}
    {confirmDialog}
  </section>;
}
