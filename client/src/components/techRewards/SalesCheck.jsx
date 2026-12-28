// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Checkbox } from '../ui/Checkbox';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { adminFetch } from '../../lib/adminFetch';
import { centsToDollars, dayLabel } from '../payroll/payrollFormat';

// Staff page, Pay > Rewards (owner 2026-12-23): the technician's sales the office checks before they pay, and the later
// steps of each plan. The server owns every rule and the rate. Nothing is saved until the admin has seen the review,
// because a saved rate or date never changes.

const PATH = '/admin/tech-rewards-scoreboard/sales-check';
const SERVICES = {
  pest: 'Pest', mosquito: 'Mosquito', termite: 'Termite', rodent: 'Rodent', lawn: 'Lawn', tree_shrub: 'Tree and shrub',
  commercial: 'Commercial', one_time: 'One-time service',
};
// These climb the sales ladder. A plan of anything else pays 5%, so it has no separate 5% part.
const LADDER_SERVICES = ['pest', 'mosquito', 'termite', 'rodent'];
const PLANS = { recurring: 'Recurring, pays each visit', prepaid: 'Recurring, paid for the year', one_time: 'One-time' };
const SOURCES = {
  flag: 'They flagged the work on site.', office: 'The office set them as the seller.', print: 'The customer used their printed code.',
  creator: 'They wrote the walk-up quote.', scan: 'The customer scanned their quote code.',
};
const STEPS = {
  first: { field: 'firstCompletedOn', label: 'First visit done' },
  second: { field: 'secondPaidOn', label: 'First two visits done and paid' },
  job: { field: 'firstCompletedOn', label: 'Job finished' },
  day180: { field: 'day180ActiveVerifiedOn', label: 'Still a customer after day 180' },
  cancel: { field: 'cancelledOn', label: 'Cancelled' },
};
const REASONS = {
  moving_or_property_change: 'Moving or property change', customer_moved: 'Moved', home_sold: 'Sold the home',
  customer_deceased: 'Passed away', other: 'Another reason',
};
const percent = bps => `${Number(bps) / 100}%`;
// The lawn, tree and shrub part of a mixed quote pays 5% beside the rate of the rest.
const rateText = (bps, { flatValueCents }) => (flatValueCents > 0 && bps > 500 ? `${percent(bps)} and 5%` : percent(bps));
const Options = ({ from }) => Object.entries(from).map(([value, label]) => <option key={value} value={value}>{label}</option>);

export async function request(path, options) {
  const response = await adminFetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load the sales.');
  return data;
}

function rowFact(item) {
  if (item.tooLate) return 'Cannot be checked: a newer sale was checked first';
  if (item.step === 'check') return `Sold ${dayLabel(item.soldOn)}`;
  if (item.step === 'day180') return `Day 180 ${item.due ? 'was' : 'is'} ${dayLabel(item.dueOn)}`;
  if (item.step === 'job') return 'Waiting for the job to be finished';
  if (item.due) return `${STEPS[item.step].label} ${dayLabel(item.suggestedOn)}`;
  if (item.firstUnpaidOn) return `First visit done ${dayLabel(item.firstUnpaidOn)}, no payment found`;
  if (item.doneOn) return `Second visit done ${dayLabel(item.doneOn)}, no payment found`;
  return item.step === 'first' ? 'Waiting for the first visit' : 'Waiting for the second paid visit';
}

const cents = text => {
  const clean = text.replace(/[$,\s]/g, '');
  return /^\d+(\.\d{1,2})?$/.test(clean) ? Math.round(Number(clean) * 100) : null;
};

// A sale payroll already pays by its invoices takes no plan value: it stays on that path.
const hasValue = (form, item) => form.plan !== 'one_time' && !item.inLedger;
// Before 2027 a sale pays one rate on all of it.
const hasFlatPart = (form, item) => hasValue(form, item) && !item.oneRate && LADDER_SERVICES.includes(form.service);

function checkBody(form, item) {
  const isRecurring = form.plan !== 'one_time';
  return {
    kind: 'check', originationVerified: form.brought, priceListVerified: form.fullPrice, serviceCategory: form.service,
    isRecurring, isAnnualPrepay: form.plan === 'prepaid', ...(hasValue(form, item) ? { firstYearValueCents: cents(form.value) } : {}),
    ...(hasFlatPart(form, item) ? { flatValueCents: cents(form.flat) } : {}),
  };
}

function stepBody(form) {
  return { kind: 'step', [STEPS[form.step].field]: form.date, ...(form.step === 'cancel' ? { cancelReason: form.reason } : {}) };
}

const flatReady = (form, item) => !hasFlatPart(form, item) || (cents(form.flat) != null && cents(form.flat) < cents(form.value));
const checkReady = (form, item) => form.brought && form.fullPrice && form.service && form.plan
  && (!hasValue(form, item) || (cents(form.value) > 0 && flatReady(form, item)));
const stepReady = form => form.date && (form.step !== 'cancel' || form.reason);

const blankForm = item => ({
  brought: false, fullPrice: false, service: '', plan: item.mode === 'one_time' ? 'one_time' : '', value: '', flat: '', proof: '',
  step: item.step, date: item.suggestedOn || '', reason: '',
});

// A one-time job on a plan quote pays only as part of the plan value, so the office has to add it (offer letter v16).
const valueHelp = item => [
  item.estimateAnnualCents && `The estimate says ${centsToDollars(item.estimateAnnualCents)} a year.`,
  !item.oneRate && 'Add the price of any one-time job on the same quote.',
].filter(Boolean).join(' ') || undefined;

function CheckFields({ item, form, set }) {
  const plans = Object.fromEntries(Object.entries(PLANS).filter(([key]) => !item.mode || (key === 'one_time') === (item.mode === 'one_time')));
  return <>
    <div>
      <Checkbox id="sale-brought" label={`${item.technicianName} brought in this customer`} checked={form.brought} onChange={e => set({ brought: e.target.checked })} />
      <p className="m-0 text-ui-caption text-ink-secondary">{SOURCES[item.source]}</p>
    </div>
    <Checkbox id="sale-price" label="Sold at full price" checked={form.fullPrice} onChange={e => set({ fullPrice: e.target.checked })} />
    <Field label="Service" help="If the quote also has lawn or tree and shrub, choose the other one."><Select value={form.service} onChange={e => set({ service: e.target.value })}><option value="">Choose</option><Options from={SERVICES} /></Select></Field>
    <Field label="Plan"><Select value={form.plan} onChange={e => set({ plan: e.target.value })}><option value="">Choose</option><Options from={plans} /></Select></Field>
    {form.plan && hasValue(form, item) && <Field label="First-year value ($)" help={valueHelp(item)}>
      <Input inputMode="decimal" autoComplete="off" value={form.value} onChange={e => set({ value: e.target.value })} />
    </Field>}
    {form.plan && hasFlatPart(form, item) && <Field label="Lawn, tree, shrub and one-time part of that ($)" help="This part pays 5%. Enter 0 if there is none.">
      <Input inputMode="decimal" autoComplete="off" value={form.flat} onChange={e => set({ flat: e.target.value })} />
    </Field>}
  </>;
}

function StepFields({ item, form, set, today }) {
  const steps = { [item.step]: STEPS[item.step].label, ...(item.cancelledOn ? {} : { cancel: STEPS.cancel.label }) };
  const unpaidSecond = form.step === 'cancel' && item.step !== 'day180' && item.doneOn && !(item.step === 'second' && item.due);
  return <>
    <Field label="Step"><Select value={form.step} onChange={e => set({ step: e.target.value, date: e.target.value === item.step ? item.suggestedOn || '' : '' })}><Options from={steps} /></Select></Field>
    {item.cancelledOn && <p className="m-0">They cancelled {dayLabel(item.cancelledOn)}, after this was earned.</p>}
    {unpaidSecond && <p role="alert" className="m-0 text-alert-fg">The second visit was done {dayLabel(item.doneOn)}. If both visits were paid before they cancelled, save that first.</p>}
    {form.step === 'day180' && !item.cancelledOn && item.customerActive === false && <p className="m-0 text-ui-caption text-alert-fg">This customer is marked inactive.</p>}
    <Field label="Date"><Input type="date" min={item.soldOn} max={item.cancelledOn || today} value={form.date} onChange={e => set({ date: e.target.value })} /></Field>
    {form.step === 'cancel' && <Field label="Reason"><Select value={form.reason} onChange={e => set({ reason: e.target.value })}><option value="">Choose</option><Options from={REASONS} /></Select></Field>}
  </>;
}

function Review({ item, form, result }) {
  if (item.step !== 'check') return <p className="m-0">{STEPS[form.step].label}: {dayLabel(form.date)}. This date cannot change once saved.</p>;
  return <>
    <p className="m-0 text-ui-title font-semibold">{item.technicianName} earns {rateText(result.rateBps, result)}</p>
    <p className="m-0">{SERVICES[form.service]}, {PLANS[form.plan].toLowerCase()}{hasValue(form, item) ? `, ${centsToDollars(cents(form.value))} first year` : ''}{result.flatValueCents > 0 ? `, of which ${centsToDollars(result.flatValueCents)} pays 5%` : ''}. This cannot change once saved.</p>
    {result.previewBps > result.rateBps && <p role="alert" className="m-0 text-alert-fg">The sales ladder is off. With it on, this sale would earn {rateText(result.previewBps, result)}.</p>}
  </>;
}

function SaleDialog({ item, older, today, onClose, onSaved }) {
  const [form, setForm] = useState(() => blankForm(item));
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const checking = item.step === 'check';
  const ready = (checking ? checkReady(form, item) : stepReady(form)) && form.proof.trim();
  const set = patch => setForm(prev => ({ ...prev, ...patch }));

  async function send(apply) {
    setBusy(true); setError('');
    const body = {
      ...(checking ? checkBody(form, item) : stepBody(form)), evidenceRef: form.proof.trim().replace(/\s+/g, '-'),
      apply, ...(apply ? { expectedRateBps: result.rateBps } : {}),
    };
    try {
      const saved = await request(`${PATH}/${encodeURIComponent(item.estimateId)}`, { method: 'POST', body });
      if (apply) onSaved(); else setResult(saved);
    } catch (failure) { setError(failure.message); setResult(null); }
    setBusy(false);
  }

  return <Dialog open onClose={onClose}>
    <DialogHeader onClose={onClose} closeDisabled={busy}>
      <DialogTitle>{item.customerName}</DialogTitle>
      <p className="m-0 text-ui-caption text-ink-secondary">{item.technicianName}, sold {dayLabel(item.soldOn)}</p>
    </DialogHeader>
    <DialogBody className="grid gap-4">
      {older && <p role="alert" className="m-0 text-alert-fg">Check {older.customerName} first, sold {dayLabel(older.soldOn)}. If you save this one first, the older sale can never be checked.</p>}
      {result ? <Review item={item} form={form} result={result} /> : <fieldset disabled={busy} className="contents">
        {checking ? <CheckFields item={item} form={form} set={set} /> : <StepFields item={item} form={form} set={set} today={today} />}
        <Field label="Proof (call, message or invoice number)"><Input maxLength={96} autoComplete="off" value={form.proof} onChange={e => set({ proof: e.target.value })} /></Field>
      </fieldset>}
      {error && <p role="alert" className="m-0 text-alert-fg">{error}</p>}
    </DialogBody>
    <DialogFooter>
      {result && <Button variant="ghost" disabled={busy} onClick={() => setResult(null)}>Back</Button>}
      <Button variant="primary" disabled={busy || !ready} onClick={() => send(Boolean(result))}>{result ? 'Save' : 'Review'}</Button>
    </DialogFooter>
  </Dialog>;
}

// A one-time sale can be checked in any order.
const olderUnchecked = (items, item) => items.find(other => item.step === 'check' && other.step === 'check' && !other.tooLate
  && item.mode !== 'one_time' && other.mode !== 'one_time'
  && other.technicianId === item.technicianId && other.soldOn < item.soldOn);

export default function SalesCheck({ onSaved, refresh = 0 }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null);
  const load = useCallback(() => request(PATH).then(next => { setData(next); setError(''); }).catch(failure => setError(failure.message)), []);
  useEffect(() => { load(); }, [load, refresh]);

  if (!error && !data?.items?.length) return null;
  return <Card className="grid gap-3 p-4" aria-label="Sales">
    <h3 className="m-0 text-ui-title font-semibold waves-heading">Sales</h3>
    {error && <><p role="alert" className="m-0 text-alert-fg">{error}</p><Button onClick={load}>Retry</Button></>}
    {data?.items?.map(item => <div key={item.estimateId} className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <span className="block font-medium [overflow-wrap:anywhere]">{item.customerName}</span>
        <span className="block text-ui-caption text-ink-secondary">{item.technicianName} · {rowFact(item)}</span>
      </div>
      {!item.tooLate && <Button variant="primary" aria-label={`${item.step === 'check' ? 'Check' : 'Update'} ${item.customerName}`} onClick={() => setOpen(item)}>
        {item.step === 'check' ? 'Check' : 'Update'}</Button>}
    </div>)}
    {open && <SaleDialog key={open.estimateId} item={open} older={olderUnchecked(data.items, open)} today={data.asOf}
      onClose={() => setOpen(null)} onSaved={() => { setOpen(null); load(); onSaved?.(); }} />}
  </Card>;
}
