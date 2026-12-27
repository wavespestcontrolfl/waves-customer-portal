// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActionFeedback } from '../ui/ActionFeedback';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Checkbox } from '../ui/Checkbox';
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../ui/Dialog';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Radio } from '../ui/Radio';
import { Select } from '../ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import { Textarea } from '../ui/Textarea';
import { UiSurface } from '../ui/UiSurface';
import { adminFetch } from '../../lib/adminFetch';
import { etDateString } from '../../lib/timezone';
import { dayLabel, dollars } from './payrollFormat';
import PayRuns from './PayRuns';
import PayrollForms from './PayrollForms';
import PrintSlotsPanel from './PrintSlotsPanel';
import ProductionSharePanel from './ProductionSharePanel';
import { RateStepsButton } from './RateSteps';
import { SimpleIraButton, SimpleSummary } from './SimpleIra';
import './payroll-records.css';

// Staff page, Pay: Runs, Employees, Leave, Share and Forms (owner 2026-10-25, basic payroll layer 1b-2a;
// one page for each since 2026-12-27). An admin
// types the W-4 elections from the signed PAPER form and records how each W-2
// technician is paid. No SSN and no bank account number are asked for here.

const FILING_OPTIONS = [
  { value: 'single', label: 'Single or Married filing separately' },
  { value: 'married_jointly', label: 'Married filing jointly' },
  { value: 'head_of_household', label: 'Head of household' },
];
const FILING_WORDS = {
  single: 'Single or married filing separately',
  married_separately: 'Married filing separately',
  married_jointly: 'Married filing jointly',
  head_of_household: 'Head of household',
};
export const filingWords = status => FILING_WORDS[status] || 'Not recorded';

// raw: true hands back the Response (the CSV download); errors read the same.
async function call(path, { raw = false, ...options } = {}) {
  const response = await adminFetch(`/admin/payroll${path}`, options);
  if (raw && response.ok) return response;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Payroll request failed (${response.status}).`), { status: response.status });
  return data;
}

export function W4Summary({ w4 }) {
  if (!w4) return <span className="text-ink-secondary">No W-4 on file</span>;
  return <span>
    {w4.exempt ? 'Exempt' : filingWords(w4.filingStatus)}
    {w4.step2Checkbox ? ' · Step 2 box checked' : ''}
    {Number(w4.step4cExtraWithholding) > 0 ? ` · extra withholding ${dollars(w4.step4cExtraWithholding)}` : ''}
    <span className="block text-ui-caption text-ink-secondary">Form {w4.formYear} · applies from {dayLabel(w4.effectiveOn)}</span>
  </span>;
}

const blankForm = () => ({
  formYear: etDateString(new Date()).slice(0, 4),
  filingStatus: 'single', step2Checkbox: false, step3Amount: '', step4aOtherIncome: '',
  step4bDeductions: '', step4cExtraWithholding: '', exempt: false, signedOn: etDateString(), effectiveOn: '', note: '',
});

export function W4Dialog({ technician, onClose, onSaved }) {
  const [form, setForm] = useState(blankForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = key => event => setForm(prev => ({ ...prev, [key]: event.target.type === 'checkbox' ? event.target.checked : event.target.value }));

  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/w4`, {
        method: 'POST',
        body: {
          formYear: Number(form.formYear),
          filingStatus: form.filingStatus,
          step2Checkbox: form.step2Checkbox,
          step3Amount: form.step3Amount,
          step4aOtherIncome: form.step4aOtherIncome,
          step4bDeductions: form.step4bDeductions,
          step4cExtraWithholding: form.step4cExtraWithholding,
          exempt: form.exempt,
          signedOn: form.signedOn,
          ...(form.effectiveOn ? { effectiveOn: form.effectiveOn } : {}),
          ...(form.note.trim() ? { note: form.note.trim() } : {}),
        },
      });
      onSaved(`W-4 saved for ${technician.name}.`);
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  const money = (key, label) => (
    <Field label={label}>
      <Input inputMode="decimal" autoComplete="off" placeholder="0.00" value={form[key]} onChange={set(key)} />
    </Field>
  );

  return <Dialog open onClose={onClose} size="lg">
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Enter W-4 for {technician.name}</DialogTitle>
        <p className="mt-1 text-ui-caption text-ink-secondary">Keep the signed paper W-4 for 4 years. The SSN stays on the paper.</p>
      </DialogHeader>
      <DialogBody className="grid gap-4 sm:grid-cols-2">
        <Field label="Form year" required>
          <Input inputMode="numeric" value={form.formYear} onChange={set('formYear')} />
        </Field>
        <Field label="Step 1(c) filing status" required>
          <Select value={form.filingStatus} onChange={set('filingStatus')}>
            {FILING_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </Field>
        <div className="sm:col-span-2"><Checkbox id="w4-step2" label="Step 2(c) box checked" checked={form.step2Checkbox} onChange={set('step2Checkbox')} /></div>
        {money('step3Amount', 'Step 3 total credits ($)')}
        {money('step4aOtherIncome', 'Step 4(a) other income ($)')}
        {money('step4bDeductions', 'Step 4(b) deductions ($)')}
        {money('step4cExtraWithholding', 'Step 4(c) extra withholding per pay period ($)')}
        <div className="sm:col-span-2"><Checkbox id="w4-exempt" label="Exempt" checked={form.exempt} onChange={set('exempt')} /></div>
        <Field label="Date the employee signed" required>
          <Input type="date" max={etDateString(new Date())} value={form.signedOn} onChange={set('signedOn')} />
        </Field>
        <Field label="First pay date (blank: date signed)">
          <Input type="date" min={form.signedOn || undefined} value={form.effectiveOn} onChange={set('effectiveOn')} />
        </Field>
        <Field label="Note" className="sm:col-span-2">
          <Textarea rows={2} maxLength={500} value={form.note} onChange={set('note')} />
        </Field>
        {error && <p role="alert" className="text-ui-caption text-alert-fg sm:col-span-2">{error}</p>}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || !form.signedOn}>{busy ? 'Saving…' : 'Save W-4'}</Button>
      </DialogFooter>
    </form>
  </Dialog>;
}

export function PayMethodDialog({ technician, onClose, onSaved }) {
  const [payMethod, setPayMethod] = useState(technician.payMethod || 'check');
  const [consentOn, setConsentOn] = useState(technician.payMethodConsentOn || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/pay-method`, {
        method: 'PUT',
        body: { payMethod, consentOn: payMethod === 'bank_transfer' ? consentOn : null },
      });
      onSaved(`Pay method saved for ${technician.name}.`);
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return <Dialog open onClose={onClose} size="sm">
    <form onSubmit={submit} className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Pay method for {technician.name}</DialogTitle>
        <p className="mt-1 text-ui-caption text-ink-secondary">Bank account numbers stay off the portal.</p>
      </DialogHeader>
      <DialogBody className="grid gap-4">
        <fieldset className="grid gap-2 border-0 p-0">
          <legend className="ui-label mb-1">How this employee is paid</legend>
          <Radio id="pay-method-check" name="pay-method" label="Paper check" checked={payMethod === 'check'} onChange={() => setPayMethod('check')} />
          <Radio id="pay-method-bank" name="pay-method" label="Bank transfer" checked={payMethod === 'bank_transfer'} onChange={() => setPayMethod('bank_transfer')} />
        </fieldset>
        {payMethod === 'bank_transfer' && (
          <Field label="Written OK received on" required help="Florida law needs the employee's written OK before pay goes to a bank. Keep that paper.">
            <Input type="date" max={etDateString(new Date())} value={consentOn} onChange={event => setConsentOn(event.target.value)} />
          </Field>
        )}
        {error && <p role="alert" className="text-ui-caption text-alert-fg">{error}</p>}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || (payMethod === 'bank_transfer' && !consentOn)}>{busy ? 'Saving…' : 'Save pay method'}</Button>
      </DialogFooter>
    </form>
  </Dialog>;
}

export function W4HistoryDialog({ technician, onClose }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    call(`/technicians/${technician.id}/w4`)
      .then(data => { if (live) setRows(data.elections || []); })
      .catch(failure => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [technician.id]);

  return <Dialog open onClose={onClose} size="lg">
    <DialogHeader onClose={onClose}><DialogTitle>W-4 history for {technician.name}</DialogTitle></DialogHeader>
    <DialogBody>
      {error && <p role="alert" className="text-ui-caption text-alert-fg">{error}</p>}
      {!rows && !error && <p role="status">Loading…</p>}
      {rows && rows.length === 0 && <p>No W-4 on file.</p>}
      {rows && rows.length > 0 && <ol className="m-0 grid list-none gap-3 p-0" aria-label="W-4 history, newest first">
        {rows.map(row => <li key={row.id} className="rounded-sm border-hairline border-zinc-200 p-3">
          <W4Summary w4={row} />
          <span className="block text-ui-caption text-ink-secondary">
            Signed {dayLabel(row.signedOn)}
            {row.step3Amount && Number(row.step3Amount) > 0 ? ` · Step 3 ${dollars(row.step3Amount)}` : ''}
            {Number(row.step4aOtherIncome) > 0 ? ` · Step 4(a) ${dollars(row.step4aOtherIncome)}` : ''}
            {Number(row.step4bDeductions) > 0 ? ` · Step 4(b) ${dollars(row.step4bDeductions)}` : ''}
          </span>
          {row.note && <span className="block text-ui-caption">{row.note}</span>}
        </li>)}
      </ol>}
    </DialogBody>
  </Dialog>;
}

// GATE_PAYROLL_TIME_OFF: the yearly paid time off hours. A number gives the employee a time-off bank:
// a year of full weeks earns these hours, and the pay run pays paid time off only from the bank.
// Empty = no bank; the pay run pays every recorded hour.
function AllowanceSetting({ technician, onSaved }) {
  const current = technician.ptoHoursPerYear == null ? '' : String(technician.ptoHoursPerYear);
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/pto-allowance`, {
        method: 'PUT',
        body: { hoursPerYear: value.trim() === '' ? null : value.trim() },
      });
      onSaved(`Paid time off hours per year saved for ${technician.name}.`);
    } catch (failure) { setError(failure.message); }
    setBusy(false);
  }

  return <form onSubmit={save} className="flex flex-wrap items-center gap-2">
    <Input
      aria-label={`Paid time off hours per year for ${technician.name}`} className="w-24" inputMode="decimal"
      autoComplete="off" placeholder="None" value={value} onChange={event => setValue(event.target.value)}
    />
    <Button type="submit" disabled={busy || value.trim() === current}>Save</Button>
    {error && <span role="alert" className="text-ui-caption text-alert-fg">{error}</span>}
  </form>;
}

// GATE_PAYROLL_TIME_OFF: the minimum paid hours of a full workweek (offer letter). The pay run tops a week up to
// it, less the hours of time off the bank could not pay. Empty = none. The last day is typed when the employee
// leaves: its week pays the scheduled days up to it, and later weeks no minimum. The owner account sets both.
function WeekMinimumSetting({ technician, onSaved }) {
  const current = technician.paidWeekMinimumHours == null ? '' : String(technician.paidWeekMinimumHours);
  const currentLast = technician.paidWeekMinimumLastDay || '';
  const [value, setValue] = useState(current);
  const [lastDay, setLastDay] = useState(currentLast);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const showLastDay = value.trim() !== '' || currentLast !== '';

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/week-minimum`, {
        method: 'PUT',
        body: {
          hours: value.trim() === '' ? null : value.trim(),
          // Only a date box on screen is sent: a hidden one keeps the stored day.
          ...(showLastDay ? { lastDay: lastDay || null } : {}),
          // What this page showed: the server refuses the save when another tab changed it since.
          shown: { hours: technician.paidWeekMinimumHours ?? null, lastDay: technician.paidWeekMinimumLastDay || null },
        },
      });
      onSaved(`Minimum paid hours a week saved for ${technician.name}.`);
    } catch (failure) { setError(failure.message); }
    setBusy(false);
  }

  return <form onSubmit={save} className="flex flex-wrap items-center gap-2">
    <Input
      aria-label={`Minimum paid hours a week for ${technician.name}`} className="w-24" inputMode="decimal"
      autoComplete="off" placeholder="None" value={value} onChange={event => setValue(event.target.value)}
    />
    {showLastDay && <label className="flex flex-wrap items-center gap-1 text-ui-caption text-ink-secondary">
      Last day
      <Input
        type="date" aria-label={`Last day for ${technician.name}`} className="w-40"
        value={lastDay} onChange={event => setLastDay(event.target.value)}
      />
    </label>}
    <Button type="submit" disabled={busy || (value.trim() === current && lastDay === currentLast)}>Save</Button>
    {error && <span role="alert" className="text-ui-caption text-alert-fg">{error}</span>}
  </form>;
}

// GATE_PAYROLL_PAY_LINES: whether federal overtime law covers the employee. W-2 box 12
// code TT is filled only when it does. 'unset' = not set yet = no code TT.
const COVERAGE_VALUES = { true: 'yes', false: 'no' };
const coverageOf = technician => COVERAGE_VALUES[String(technician.flsaOvertimeCovered)] || 'unset';

function CoverageSetting({ technician, onSaved }) {
  const current = coverageOf(technician);
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/flsa-coverage`, {
        method: 'PUT',
        body: { covered: value === 'unset' ? null : value === 'yes' },
      });
      onSaved(`Overtime coverage saved for ${technician.name}.`);
    } catch (failure) { setError(failure.message); }
    setBusy(false);
  }

  return <form onSubmit={save} className="flex flex-wrap items-center gap-2">
    <Select aria-label={`Federal overtime law covers ${technician.name}`} value={value} onChange={event => setValue(event.target.value)}>
      <option value="unset">Not set</option>
      <option value="yes">Covered</option>
      <option value="no">Not covered</option>
    </Select>
    <Button type="submit" disabled={busy || value === current}>Save</Button>
    {error && <span role="alert" className="text-ui-caption text-alert-fg">{error}</span>}
  </form>;
}

// GATE_PAYROLL_FAMILY_EMPLOYEE: the owner's parent or spouse. Waves pays no federal or Florida
// unemployment tax on their pay. Present only when the server sends `familyEmployment`.
const RELATIONSHIP_WORDS = { parent: 'Parent', spouse: 'Spouse' };
const ENTITY_WORDS = { sole_proprietorship: 'sole proprietorship', single_member_llc: 'single-member LLC' };
const familyWords = family => (family
  ? `${RELATIONSHIP_WORDS[family.relationship]}, ${ENTITY_WORDS[family.entity]}, from ${dayLabel(family.exemptFrom)}`
  : 'Not set');

function FamilySetting({ technician, onSaved }) {
  const current = technician.familyEmployment;
  const [editing, setEditing] = useState(false);
  const [relationship, setRelationship] = useState(current?.relationship || 'parent');
  const [entity, setEntity] = useState(current?.entity || 'single_member_llc');
  const [exemptFrom, setExemptFrom] = useState(current?.exemptFrom || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function send(event, body, text) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      await call(`/technicians/${technician.id}/family-employment`, { method: 'PUT', body });
      onSaved(text);
    } catch (failure) { setError(failure.message); }
    setBusy(false);
  }

  if (!editing) {
    return <div className="flex flex-wrap items-center gap-2">
      <span>{familyWords(current)}</span>
      <Button type="button" onClick={() => setEditing(true)}>Edit</Button>
    </div>;
  }

  return <form
    onSubmit={event => send(event, { relationship, entity, exemptFrom }, `Family employee setting saved for ${technician.name}.`)}
    className="grid gap-2"
  >
    <Select aria-label={`Relationship to the owner for ${technician.name}`} value={relationship} onChange={event => setRelationship(event.target.value)}>
      <option value="parent">Parent</option>
      <option value="spouse">Spouse</option>
    </Select>
    <Select aria-label={`Employer entity for ${technician.name}`} value={entity} onChange={event => setEntity(event.target.value)}>
      <option value="single_member_llc">Single-member LLC (no S election)</option>
      <option value="sole_proprietorship">Sole proprietorship</option>
    </Select>
    <Input
      type="date" aria-label={`Family employee start date for ${technician.name}`} min="2020-01-01"
      value={exemptFrom} onChange={event => setExemptFrom(event.target.value)}
    />
    <p className="m-0 text-ui-caption text-ink-secondary">
      Waves pays no federal or Florida unemployment tax on this person's pay; income tax, Social Security and Medicare stay.
      Clear it if Waves elects S corporation status or takes a partner.
    </p>
    <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
      <Button type="submit" disabled={busy || !exemptFrom}>Save</Button>
      <Button
        type="button" variant="ghost" disabled={busy || !current}
        onClick={event => send(event, { relationship: null }, `Family employee setting cleared for ${technician.name}.`)}
      >Clear</Button>
      <Button
        type="button" variant="ghost" disabled={busy}
        onClick={() => {
          setRelationship(current?.relationship || 'parent');
          setEntity(current?.entity || 'single_member_llc');
          setExemptFrom(current?.exemptFrom || '');
          setError('');
          setEditing(false);
        }}
      >Cancel</Button>
    </div>
    {error && <span role="alert" className="text-ui-caption text-alert-fg">{error}</span>}
  </form>;
}

// GATE_PAYROLL_MERCURY_STATUS: the id Mercury gave this employee as a payee. Saving it reads the recipient from Mercury and
// shows the name only, so the owner can tell it is the right person. No account number is ever shown or kept here.
function MercuryRecipientSetting({ technician, onSaved }) {
  const current = technician.mercuryRecipientId || '';
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const data = await call(`/technicians/${technician.id}/mercury-recipient`, {
        method: 'PUT',
        body: { recipientId: value.trim() === '' ? null : value.trim() },
      });
      const name = data.technician.recipientName;
      onSaved(data.technician.mercuryRecipientId
        ? `Mercury recipient saved for ${technician.name}${name ? `. Mercury shows the name ${name}` : ''}.`
        : `Mercury recipient cleared for ${technician.name}.`);
    } catch (failure) { setError(failure.message); }
    setBusy(false);
  }

  return <form onSubmit={save} className="flex flex-wrap items-center gap-2">
    <Input
      aria-label={`Mercury recipient id for ${technician.name}`} className="w-72" autoComplete="off"
      placeholder="Not set" value={value} onChange={event => setValue(event.target.value)}
    />
    <Button type="submit" disabled={busy || value.trim() === current}>Save</Button>
    {error && <span role="alert" className="text-ui-caption text-alert-fg">{error}</span>}
  </form>;
}

function payMethodLabel(technician) {
  if (technician.payMethod === 'bank_transfer') {
    return <span>Bank transfer<span className="block text-ui-caption text-ink-secondary">Written OK {dayLabel(technician.payMethodConsentOn)}</span></span>;
  }
  return 'Paper check';
}

// A gated setting shows only when the server sent its field (gate on).
const hasField = (technicians, field) => Boolean(technicians) && technicians.some(tech => field in tech);

const COVERAGE_WORDS = { yes: 'Covered', no: 'Not covered', unset: 'Not set' };
const minimumWords = tech => [
  tech.paidWeekMinimumHours ?? 'None',
  tech.paidWeekMinimumLastDay && `last day ${dayLabel(tech.paidWeekMinimumLastDay)}`,
].filter(Boolean).join(' · ');

// Every pay setting of an employee: the field the server sends when its gate is on (the minimum paid week comes
// with the yearly hours), the label, the words on the employee card, and the editor in the Settings dialog. A
// person who is not W-2 now is listed only to clear a minimum paid week: the one setting without `w2Only`.
const SETTINGS = [
  { field: 'ptoHoursPerYear', label: 'Paid time off hours per year', words: tech => tech.ptoHoursPerYear ?? 'None', Editor: AllowanceSetting, w2Only: true },
  { field: 'ptoHoursPerYear', label: 'Minimum paid hours a week', words: minimumWords, Editor: WeekMinimumSetting },
  { field: 'flsaOvertimeCovered', label: 'Federal overtime law covers', words: tech => COVERAGE_WORDS[coverageOf(tech)], Editor: CoverageSetting, w2Only: true },
  { field: 'familyEmployment', label: 'Family employee', words: tech => familyWords(tech.familyEmployment), Editor: FamilySetting, w2Only: true },
  { field: 'mercuryRecipientId', label: 'Mercury recipient id', words: tech => tech.mercuryRecipientId || 'Not set', Editor: MercuryRecipientSetting, w2Only: true },
];
const settingsFor = (settings, tech) => settings.filter(setting => !(setting.w2Only && tech.notW2));

// One dialog holds every pay setting of an employee, so the card shows values only. Each setting keeps its own
// Save and its own request. The dialog stays open after a save, so several settings take one visit: the saved
// setting says so under its box, and a setting not saved yet keeps what was typed.
function SettingsDialog({ technician, settings, onClose, onSaved }) {
  const [done, setDone] = useState(null);
  return <Dialog open onClose={onClose} size="lg">
    <DialogHeader onClose={onClose}><DialogTitle>Pay settings for {technician.name}</DialogTitle></DialogHeader>
    <DialogBody>
      <div className="grid gap-4">
        {settingsFor(settings, technician).map(({ label, words, Editor }) => <div key={label} className="grid gap-1">
          <span className="font-medium">{label}</span>
          {/* Keyed by the saved value: after a save the box starts again from what the server kept. */}
          <Editor key={words(technician)} technician={technician} onSaved={text => { setDone({ label, text }); onSaved(text, true); }} />
          {done?.label === label && <p role="status" className="m-0 text-ui-caption text-zinc-900">{done.text}</p>}
        </div>)}
      </div>
    </DialogBody>
  </Dialog>;
}

// The dialog each button of an employee card opens. Each takes what it needs of the same props.
const DIALOGS = { w4: W4Dialog, pay: PayMethodDialog, history: W4HistoryDialog, settings: SettingsDialog };

// One page of Payroll. It loads on its first visit, then stays loaded out of sight, so what was typed is kept.
function Page({ open, children }) {
  const visited = useRef(false);
  if (open) visited.current = true;
  if (!visited.current) return null;
  return <div hidden={!open}><div className="grid grid-cols-[minmax(0,1fr)] gap-4">{children}</div></div>;
}

// A card for each employee, with every pay setting and what can be done.
function EmployeesTable({ technicians, settings, onOpen, onSaved }) {
  if (technicians.length === 0) return <p>No W-2 employees yet.</p>;
  return <Card className="overflow-hidden">
    <Table aria-label="W-2 employees" layout="records" containerClassName="payroll-employee-records">
      <THead><TR>
        <TH>Employee</TH><TH>Pay rate</TH><TH>Pay method</TH><TH>Current W-4</TH><TH>SIMPLE IRA</TH>
        {settings.map(setting => <TH key={setting.label}>{setting.label}</TH>)}
        <TH aria-label="Actions" />
      </TR></THead>
      <TBody>
        {technicians.map(tech => <TR key={tech.id}>
          <TD className="font-medium">
            {tech.name}
            {tech.employmentStatus === 'prospective' && <span className="block text-ui-caption text-ink-secondary">Not started</span>}
            {/* Listed while a minimum paid week is set, so it can be cleared after the last week is paid. */}
            {tech.notW2
              ? <span className="block text-ui-caption text-ink-secondary">Not W-2 now: clear the minimum in Settings</span>
              : tech.employmentStatus === 'inactive' && (
                <span className="block text-ui-caption text-ink-secondary">
                  {tech.paidWeekMinimumHours != null && !tech.paidWeekMinimumLastDay ? 'Left: type the last day in Settings' : 'Left'}
                </span>
              )}
          </TD>
          <TD nums data-label="Pay rate">{tech.payRate != null ? `${dollars(tech.payRate)}/hr` : 'Not set'}</TD>
          <TD data-label="Pay method">{payMethodLabel(tech)}</TD>
          <TD data-label="Current W-4"><W4Summary w4={tech.currentW4} /></TD>
          <TD data-label="SIMPLE IRA"><SimpleSummary election={tech.currentSimple} /></TD>
          {/* A person who is not W-2 now is listed only to clear a minimum: no other setting or action on the card. */}
          {settings.map(setting => <TD key={setting.label} data-label={setting.label}>
            {setting.w2Only && tech.notW2 ? null : setting.words(tech)}
          </TD>)}
          <TD>
            {/* Three or more buttons stay on one row and swipe sideways only when it is too narrow. Settings is first, so it stays in view on a phone. */}
            <div className="u-scroll-strip -m-1 flex gap-2 p-1 [&>*]:shrink-0 [&>*]:whitespace-nowrap">
              {settingsFor(settings, tech).length > 0 && <Button aria-label={`Pay settings for ${tech.name}`} onClick={() => onOpen({ kind: 'settings', tech })}>Settings</Button>}
              {!tech.notW2 && <>
                <Button onClick={() => onOpen({ kind: 'w4', tech })}>Enter W-4</Button>
                <Button onClick={() => onOpen({ kind: 'history', tech })}>History</Button>
                <SimpleIraButton call={call} technician={tech} onSaved={onSaved} />
                <RateStepsButton call={call} technician={tech} onSaved={onSaved} />
                <Button onClick={() => onOpen({ kind: 'pay', tech })}>Pay method</Button>
              </>}
            </div>
          </TD>
        </TR>)}
      </TBody>
    </Table>
  </Card>;
}

export default function PayrollSettings({ view = 'runs' }) {
  const [technicians, setTechnicians] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [dialog, setDialog] = useState(null);
  // Bumped when a pay run is finalized or voided, so the tax form figures refetch.
  const [formsVersion, setFormsVersion] = useState(0);
  // Bumped whenever any employee payroll setting (W-4, SIMPLE IRA, pay method, rate steps, coverage, family, Mercury) saves.
  const [settingsVersion, setSettingsVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      const data = await call('/technicians');
      const list = data.technicians || [];
      setTechnicians(list); setError('');
      // An open dialog follows its person: it shows the values just loaded, and closes when the person left the
      // list (a person who is not W-2 now, once the minimum is cleared).
      setDialog(open => {
        const tech = open && list.find(item => item.id === open.tech.id);
        return tech ? { ...open, tech } : null;
      });
    } catch (failure) { setError(failure.message); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const close = () => setDialog(null);
  // Every dialog closes on its save, except Settings (keepDialog): it shows its own saved line, and the page shows
  // the last message once no dialog covers it.
  const saved = async (text, keepDialog = false) => {
    if (!keepDialog) setDialog(null);
    setMessage(text);
    await load();
    setSettingsVersion(v => v + 1);
  };
  // Each is present only when the server has its gate on: GATE_PAYROLL_TIME_OFF (yearly hours, minimum week),
  // GATE_PAYROLL_PAY_LINES (overtime law), GATE_PAYROLL_FAMILY_EMPLOYEE, GATE_PAYROLL_MERCURY_STATUS.
  const settings = SETTINGS.filter(setting => hasField(technicians, setting.field));
  // The yearly hours and the minimum paid week of every employee as one text: the open draft and the time-off
  // panel's banks reload when it changes, so a draft the setting changed shows as out of date.
  const bankKey = (technicians || []).map(tech => `${tech.id}:${tech.ptoHoursPerYear ?? ''}:${tech.paidWeekMinimumHours ?? ''}:${tech.paidWeekMinimumLastDay ?? ''}`).join('|');

  const OpenDialog = dialog && DIALOGS[dialog.kind];

  return <UiSurface density="touch">
    {error && <ActionFeedback error onRetry={load} className="mb-4">{error}</ActionFeedback>}
    <Page open={view === 'employees'}>
    {message && !dialog && <p role="status" className="m-0 text-ui-caption text-zinc-900">{message}</p>}
    {!technicians && !error && <p role="status">Loading payroll settings…</p>}
    {technicians && <EmployeesTable technicians={technicians} settings={settings} onOpen={setDialog} onSaved={saved} />}
    {/* After the employees, so it never moves down under a finger. */}
    {(technicians || error) && <PrintSlotsPanel call={call} />}
    </Page>
    <Page open={view === 'share'}><ProductionSharePanel call={call} technicians={technicians} /></Page>
    <Page open={view === 'runs' || view === 'leave'}><PayRuns call={call} view={view} bankKey={bankKey} settingsKey={settingsVersion} onRunsChanged={() => setFormsVersion(v => v + 1)} /></Page>
    <Page open={view === 'forms'}><PayrollForms call={call} refreshKey={formsVersion} /></Page>
    {OpenDialog && <OpenDialog technician={dialog.tech} settings={settings} onClose={close} onSaved={saved} />}
  </UiSurface>;
}
