// admin-ui-standard: v1
// The pay, PTO, holiday and equipment terms that documents share. Issuing them makes a new version of every document that uses them.
import { useState } from 'react';
import { etDatetimeLocalValue } from '../../lib/timezone';
import SheetRows, { InfoSheet, OpenRow, RowCard, TakeOff } from '../protocols/SheetRows';
import { ActionFeedback, Button, Checkbox, Field, Input, Select, Textarea, cn } from '../ui';
import { FormCard, FormPage, ListSection, useSave } from './FormParts';
import { dateLabel, request } from './common';
import useStaffRead from './useStaffRead';

const newTier = { after_years: '', hours_per_year: '' };
const EMPTY = { pay_frequency: '', pay_schedule: '', pto_accrual: [newTier], paid_holidays: [], unpaid_holidays: [], equipment_deduction_terms: '' };
const filled = (lines) => lines.map((line) => line.trim()).filter(Boolean);
const issueValues = (values, effective, last) => request('/policy-values', {
  base_revision_id: last?.id || null,
  effective_at: effective,
  values: {
    ...values,
    pto_accrual: values.pto_accrual.map((tier) => ({ after_years: Number(tier.after_years), hours_per_year: Number(tier.hours_per_year) })),
    paid_holidays: filled(values.paid_holidays),
    unpaid_holidays: filled(values.unpaid_holidays),
  },
});

function AccrualTiers({ tiers, onChange }) {
  // The last one stays: a policy has at least one.
  const several = tiers.length > 1;
  const line = cn('grid items-center gap-3 border-t border-hairline border-zinc-200 px-4 py-2 first:border-t-0', several ? 'grid-cols-[1fr_1fr_2.75rem]' : 'grid-cols-2');
  const box = (at, key, name, max) => (
    <Input type="number" min="0" max={max} step="any" required aria-label={`${name}, row ${at + 1}`} value={tiers[at][key]}
      onChange={(event) => onChange(tiers.map((tier, i) => (i === at ? { ...tier, [key]: event.target.value } : tier)))} />
  );
  return (
    <ListSection title="PTO accrual schedule" addLabel="Add PTO row" onAdd={() => onChange([...tiers, newTier])}>
      <li className={cn(line, 'text-14 font-medium')}><span>After years of service</span><span>Hours per year</span></li>
      {tiers.map((_, at) => (
        <li key={at} className={line}>
          {box(at, 'after_years', 'After years of service', 60)}
          {box(at, 'hours_per_year', 'Hours per year', 2080)}
          {several && <TakeOff label={`Remove row ${at + 1}`} onClick={() => onChange(tiers.filter((_tier, i) => i !== at))} />}
        </li>
      ))}
    </ListSection>
  );
}

function Revision({ revision: { revision, effective_at: from, content_hash: hash, values }, onClose }) {
  const wording = (text) => [<span key="text" className="whitespace-pre-wrap">{text}</span>];
  return (
    <InfoSheet title={`Revision ${revision}`} note={dateLabel(from)} onClose={onClose}>
      <RowCard><OpenRow name="Pay frequency" value={values.pay_frequency} /></RowCard>
      <SheetRows title="Pay dates and processing rules" lines={wording(values.pay_schedule)} />
      <SheetRows title="PTO accrual schedule" lines={values.pto_accrual.map(({ after_years: years, hours_per_year: hours }) => `${years} ${years === 1 ? 'year' : 'years'} of service: ${hours} hours per year`)} />
      <SheetRows title="Paid holidays" lines={values.paid_holidays} />
      <SheetRows title="Unpaid holidays" lines={values.unpaid_holidays} />
      <SheetRows title="Approved equipment deduction terms" lines={wording(values.equipment_deduction_terms)} />
      <p className="m-0 break-all text-14 text-ink-secondary">SHA-256: {hash}</p>
    </InfoSheet>
  );
}

function ValuesForm({ revisions, onSaved, onClose }) {
  const [last] = revisions;
  const [start] = useState(() => ({ values: last?.values || EMPTY, effective: etDatetimeLocalValue(new Date(Date.now() + 5 * 60000)) }));
  const [values, setValues] = useState(start.values);
  const [effective, setEffective] = useState(start.effective);
  const [approved, setApproved] = useState(false);
  const [opened, setOpened] = useState(null); // the revision in a pop-up
  const { busy, failed, save } = useSave();
  // The approval is for the terms on the screen: others need their own.
  const change = (some) => { setValues((had) => ({ ...had, ...some })); setApproved(false); };
  const typed = (key) => ({ value: values[key], onChange: (event) => change({ [key]: event.target.value }) });
  const lines = (key) => ({ value: values[key].join('\n'), onChange: (event) => change({ [key]: event.target.value.split('\n') }) });
  const issue = () => save(() => issueValues(values, effective, last),
    ({ policy, revised_version_ids: versions }) => onSaved(`Policy revision ${policy.revision} issued; ${versions.length} document versions created.`));

  return (
    <FormPage changed={values !== start.values || effective !== start.effective} busy={busy} onClose={onClose}>
      <form onSubmit={(event) => { event.preventDefault(); void issue(); }}>
        <fieldset disabled={busy} className="m-0 min-w-0 space-y-5 border-0 p-0">
          <FormCard title="Shared policy values">
            <Field label="Pay frequency">
              <Select {...typed('pay_frequency')} required>
                {!values.pay_frequency && <option value="">Choose</option>}
                {['weekly', 'biweekly', 'semi-monthly', 'monthly'].map((name) => <option key={name}>{name}</option>)}
              </Select>
            </Field>
            <Field label="Pay dates and processing rules"><Textarea {...typed('pay_schedule')} maxLength={475} required /></Field>
          </FormCard>
          <AccrualTiers tiers={values.pto_accrual} onChange={(tiers) => change({ pto_accrual: tiers })} />
          <FormCard title="Holidays">
            <Field label="Paid holidays, one per line"><Textarea {...lines('paid_holidays')} /></Field>
            <Field label="Unpaid holidays, one per line"><Textarea {...lines('unpaid_holidays')} /></Field>
          </FormCard>
          <FormCard title="Equipment">
            <Field label="Approved equipment deduction terms"><Textarea {...typed('equipment_deduction_terms')} rows={6} maxLength={4000} required /></Field>
          </FormCard>
          <FormCard title="Issue">
            <Field label="Effective date and time (Eastern)"><Input type="datetime-local" value={effective} onChange={(event) => { setEffective(event.target.value); setApproved(false); }} required /></Field>
            <p className="m-0">Issuing creates a new published version of every document bound to these values and requires staff to re-acknowledge affected onboarding policies.</p>
            <Checkbox id="values-approved" label="I approve these terms and their application to all bound documents." checked={approved} onChange={(event) => setApproved(event.target.checked)} required />
            {failed && <ActionFeedback error>{failed}</ActionFeedback>}
            <div><Button type="submit" loading={busy} disabled={!approved}>Issue</Button></div>
          </FormCard>
        </fieldset>
      </form>
      {revisions.length > 0 && (
        <RowCard title="History">
          {revisions.map((revision) => <OpenRow key={revision.id} name={`Revision ${revision.revision}`} note={dateLabel(revision.effective_at)} onOpen={() => setOpened(revision)} />)}
        </RowCard>
      )}
      {opened && <Revision revision={opened} onClose={() => setOpened(null)} />}
    </FormPage>
  );
}

export default function PolicyValuesEditor({ onClose, onSaved }) {
  const { data, error, retry } = useStaffRead('/policy-values');
  if (data) return <ValuesForm revisions={data.revisions} onSaved={onSaved} onClose={onClose} />;
  return (
    <FormPage onClose={onClose}>
      {error ? <ActionFeedback error onRetry={retry}>{error}</ActionFeedback> : <ActionFeedback>Loading</ActionFeedback>}
    </FormPage>
  );
}
