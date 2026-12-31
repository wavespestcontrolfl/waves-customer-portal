// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { ActionFeedback } from '../ui/ActionFeedback';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Select } from '../ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import { Tab, TabList, Tabs } from '../ui/Tabs';
import { etDateString } from '../../lib/timezone';
import { centsToDollars } from './payrollFormat';
import './payroll-records.css';

// Staff page, Pay > Forms (owner 2026-10-25, basic payroll layer 3a, dark behind
// GATE_PAYROLL_FORM_FIGURES). The line-by-line figures to type onto Form 941, the
// Florida RT-6, Form 940 and each W-2 with the W-3 totals. The portal fills in no
// form and files nothing. No SSN, EIN or bank number is held: those fields say
// "Enter from your records". With the gate off the server answers 404 and the page
// says so.

const FIRST_YEAR = 2026;
const FROM_RECORDS = 'Enter from your records';

// A plain decimal pastes into a form field better than "$1,234.56".
const plainAmount = (kind, value) => {
  if (kind === 'count') return String(value);
  const sign = value < 0 ? '-' : '';
  return `${sign}${(Math.abs(value) / 100).toFixed(2)}`;
};

const shown = (kind, value) => (kind === 'count' ? String(value) : centsToDollars(value));

function selectText(node) {
  if (!node || typeof window === 'undefined' || !window.getSelection) return;
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

// One amount with its copy button. If the browser refuses the clipboard, the
// number is selected so the person can press the copy keys.
function Amount({ label, kind, value }) {
  const textRef = useRef(null);
  const [state, setState] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(plainAmount(kind, value));
      setState('copied');
    } catch {
      selectText(textRef.current);
      setState('selected');
    }
  }
  return <span className="payroll-form-amount">
    <span ref={textRef} className="tabular-nums">{shown(kind, value)}</span>
    {value !== 0 && <Button size="sm" aria-label={`Copy ${label}`} onClick={copy}>
      {state === 'copied' ? 'Copied' : state === 'selected' ? 'Selected' : 'Copy'}
    </Button>}
    {state === 'selected' && <span role="status" className="text-ui-caption text-ink-secondary">Selected. Press Ctrl+C or Cmd+C.</span>}
  </span>;
}

// One row for each line of a form: its number, its name and its amounts. A line with two amounts names each.
function LineTable({ name, rows, pair = ['Wages', 'Tax'] }) {
  return <Table aria-label={name} className="payroll-form-lines">
    <THead className="sr-only"><TR><TH>Line</TH><TH>Description</TH><TH>Amount</TH></TR></THead>
    <TBody>
      {rows.map((row, index) => {
        const amountName = `${name} line ${row.line}`;
        return <TR key={row.key || `${row.line}-${index}`}>
          <TD nums className="payroll-form-line text-ink-secondary">{row.line}</TD>
          <TD>
            {row.label}
            {row.kind === 'text' && <strong className="block font-medium">{row.value}</strong>}
            {row.rate && <span className="block text-ui-caption text-ink-secondary">Rate {row.rate}</span>}
            {row.note && <span className="block text-ui-caption text-ink-secondary">{row.note}</span>}
          </TD>
          <TD nums align="right">
            {row.kind !== 'text' && <>
              {row.value2 !== undefined && <span className="block text-ui-caption text-ink-secondary">{pair[0]}</span>}
              <Amount label={`${amountName} ${row.kind === 'count' ? 'count' : 'amount'}`} kind={row.kind} value={row.value} />
            </>}
            {row.value2 !== undefined && <>
              <span className="mt-2 block text-ui-caption text-ink-secondary">{pair[1]}</span>
              <Amount label={`${amountName} ${pair[1].toLowerCase()}`} kind="cents" value={row.value2} />
            </>}
          </TD>
        </TR>;
      })}
    </TBody>
  </Table>;
}

function Notes({ notes }) {
  if (!notes || notes.length === 0) return null;
  return <ul className="m-0 grid list-none gap-1 p-0 text-ui-caption text-ink-secondary">
    {notes.map(note => <li key={note}>{note}</li>)}
  </ul>;
}

const w2Rows = form => [
  { line: 'Box 1', label: 'Wages, tips, other compensation', kind: 'cents', value: form.box1 },
  { line: 'Box 2', label: 'Federal income tax withheld', kind: 'cents', value: form.box2 },
  { line: 'Box 3', label: 'Social security wages', kind: 'cents', value: form.box3 },
  { line: 'Box 4', label: 'Social security tax withheld', kind: 'cents', value: form.box4 },
  { line: 'Box 5', label: 'Medicare wages and tips', kind: 'cents', value: form.box5 },
  { line: 'Box 6', label: 'Medicare tax withheld (with Additional Medicare Tax)', kind: 'cents', value: form.box6 },
  ...(form.box12TT ? [{ line: 'Box 12 TT', label: 'Qualified overtime compensation', kind: 'cents', value: form.box12TT }] : []),
  // Only with GATE_PAYROLL_PAY_LINES on: the employer's cafeteria-plan HSA contributions.
  ...(form.box12W ? [{ line: 'Box 12 W', label: 'Employer contributions to a health savings account (cafeteria plan)', kind: 'cents', value: form.box12W }] : []),
  // SIMPLE IRA: the employee's savings are in boxes 3 and 5 but not box 1; a participant has box 13 checked.
  ...(form.box12S ? [{ line: 'Box 12 S', label: 'Employee SIMPLE IRA salary reduction (not in box 1)', kind: 'cents', value: form.box12S }] : []),
  ...(form.box13RetirementPlan ? [{ line: 'Box 13', label: 'Retirement plan', kind: 'text', value: 'Check the box' }] : []),
];

const w3Rows = totals => [
  { line: 'Box c', label: 'Total number of Forms W-2', kind: 'count', value: totals.boxC },
  { line: 'Box 1', label: 'Wages, tips, other compensation', kind: 'cents', value: totals.box1 },
  { line: 'Box 2', label: 'Federal income tax withheld', kind: 'cents', value: totals.box2 },
  { line: 'Box 3', label: 'Social security wages', kind: 'cents', value: totals.box3 },
  { line: 'Box 4', label: 'Social security tax withheld', kind: 'cents', value: totals.box4 },
  { line: 'Box 5', label: 'Medicare wages and tips', kind: 'cents', value: totals.box5 },
  { line: 'Box 6', label: 'Medicare tax withheld (with Additional Medicare Tax)', kind: 'cents', value: totals.box6 },
];

const rt6EmployeeRows = employees => employees.map(employee => ({
  line: '', key: employee.technicianId || employee.name, label: employee.name, note: `Social Security number: ${employee.ssn || FROM_RECORDS}`,
  kind: 'cents', value: employee.grossCents, value2: employee.taxableCents,
}));

function Rt6({ form, name }) {
  return <>
    <LineTable name={name} rows={form.rows} />
    {form.employees?.length > 0 && <LineTable name="RT-6 employee list" rows={rt6EmployeeRows(form.employees)} pair={['Gross wages', 'Taxable wages']} />}
    <Notes notes={form.notes} />
  </>;
}

function W2s({ data, year }) {
  if (data.w2.length === 0) return <p className="m-0">No final pay checks in {year}.</p>;
  const notes = [...new Set(data.w2.map(form => form.state).filter(Boolean)),
    `Employer: ${data.employer?.name || ''}, ${data.employer?.address || ''}. EIN: ${FROM_RECORDS}.`];
  return <>
    {data.w2.map(form => <div key={form.technicianId} className="grid gap-2">
      <h3 className="m-0 text-ui-body font-medium">{form.name}</h3>
      <p className="m-0 text-ui-caption text-ink-secondary">
        Social Security number: {form.ssn || FROM_RECORDS}. Address: {form.address || FROM_RECORDS}.
      </p>
      <LineTable name={`W-2 for ${form.name}`} rows={w2Rows(form)} />
    </div>)}
    <div className="grid gap-2">
      <h3 className="m-0 text-ui-body font-medium">W-3 totals</h3>
      <LineTable name="W-3 totals" rows={w3Rows(data.w3)} />
    </div>
    <Notes notes={notes} />
  </>;
}

// The four forms. 941 and RT-6 are for a quarter; 940 and the W-2s are for the whole year, so those show no quarter.
const FORMS = [
  { key: '941', label: '941', quarterly: true },
  { key: 'rt6', label: 'RT-6', quarterly: true },
  { key: '940', label: '940' },
  { key: 'w2', label: 'W-2' },
];

function FormFigures({ form, data, year, quarter }) {
  if (form === 'w2') return <W2s data={data} year={year} />;
  if (form === 'rt6') return <Rt6 form={data.rt6} name={`RT-6 Q${quarter} ${year}`} />;
  const figures = form === '940' ? data.f940 : data.f941;
  return <>
    <LineTable name={form === '940' ? `Form 940 ${year}` : `Form 941 Q${quarter} ${year}`} rows={figures.rows} />
    <Notes notes={figures.notes} />
  </>;
}

export default function PayrollForms({ call, refreshKey = 0 }) {
  const thisYear = Number(etDateString(new Date()).slice(0, 4));
  const thisQuarter = Math.ceil(Number(etDateString(new Date()).slice(5, 7)) / 3);
  const [form, setForm] = useState('941');
  const [year, setYear] = useState(Math.max(thisYear, FIRST_YEAR));
  const [quarter, setQuarter] = useState(thisQuarter);
  const [data, setData] = useState(null);
  const [off, setOff] = useState(false);
  const [answered, setAnswered] = useState(false);
  const [error, setError] = useState('');
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    setData(null); setError('');
    call(`/forms?year=${year}&quarter=${quarter}`)
      .then(result => { if (live) { setData(result); setOff(false); setAnswered(true); } })
      .catch(failure => {
        if (!live) return;
        if (failure.status === 404) setOff(true);
        else { setError(failure.message); setAnswered(true); }
      });
    return () => { live = false; };
    // refreshKey: PayrollSettings bumps it when a pay run is finalized or voided.
  }, [call, year, quarter, refreshKey, tries]);

  if (off) return <p className="m-0">Tax forms are turned off.</p>;
  if (!answered) return <p role="status" className="m-0">Loading tax form figures…</p>;

  const years = [];
  for (let y = Math.max(thisYear, FIRST_YEAR); y >= FIRST_YEAR; y -= 1) years.push(y);
  const { quarterly } = FORMS.find(item => item.key === form);

  return <section aria-label="Tax forms" className="grid grid-cols-[minmax(0,1fr)] gap-4">
    <Tabs value={form} onValueChange={setForm} variant="section">
      <TabList aria-label="Tax form">{FORMS.map(item => <Tab key={item.key} value={item.key}>{item.label}</Tab>)}</TabList>
    </Tabs>
    <div data-swipe-free className={quarterly ? 'grid grid-cols-2 gap-3' : 'grid gap-3'}>
      <Field label="Year">
        <Select value={year} onChange={event => setYear(Number(event.target.value))}>
          {years.map(y => <option key={y} value={y}>{y}</option>)}
        </Select>
      </Field>
      {quarterly && <Field label="Quarter">
        <Select value={quarter} onChange={event => setQuarter(Number(event.target.value))}>
          {[1, 2, 3, 4].map(q => <option key={q} value={q}>Q{q}</option>)}
        </Select>
      </Field>}
    </div>
    {error && <ActionFeedback error onRetry={() => setTries(n => n + 1)}>{error}</ActionFeedback>}
    {!data && !error && <p role="status" className="m-0">Loading tax form figures…</p>}
    {data && <Card className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4">
      <FormFigures form={form} data={data} year={year} quarter={quarter} />
    </Card>}
  </section>;
}
