// admin-ui-standard: v1
// A technician changes the plan of a stop on their own route (owner 2026-12-26): the price of its coming visits, and how often a
// general pest plan is visited. A new frequency moves visits, so the new dates show before it saves.
import { useEffect, useState } from 'react';
import { ActionFeedback, Button, Field, Input, Select } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDateOnly } from '../../lib/timezone';
import { REPEATS } from './BookVisitSheet';
import { ToolSheet } from './StopToolSheets';

const day = (date) => formatETDateOnly(date, { month: 'short', day: 'numeric' });
const days = (dates) => dates.map(day).join(', ');
const money = (price) => `$${price.toFixed(2)}`;

function usePlan(path) {
  const [state, setState] = useState({});
  useEffect(() => {
    let left = false;
    adminFetch(path)
      .then((plan) => { if (!left) setState({ plan }); })
      .catch((err) => { if (!left) setState({ error: err.message || 'The plan did not load. Close this and try again.' }); });
    return () => { left = true; };
  }, [path]);
  return state;
}

function NewDates({ preview }) {
  return (
    <div className="space-y-1 text-16 text-ink-primary">
      {preview.keptVisit && <p className="m-0">{day(preview.keptVisit.date)} stays as booked, at {money(preview.keptVisit.perVisit)}.</p>}
      {preview.replacedVisits.length > 0 && <p className="m-0">Removed: {days(preview.replacedVisits)}</p>}
      <p className="m-0">New visits: {days(preview.newVisits)}</p>
    </div>
  );
}

function PlanForm({ path, plan, busy, setBusy, onSaved }) {
  const [repeat, setRepeat] = useState(plan.repeat);
  const [text, setText] = useState(String(plan.price ?? ''));
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const valid = /^\d+(\.\d{1,2})?$/.test(text.trim());
  const price = Number(text);
  const moves = repeat !== plan.repeat;
  const change = (set) => (event) => { set(event.target.value); setPreview(null); setError(''); };
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const saved = await adminFetch(path, { method: 'PUT', body: JSON.stringify({ repeat, price, was: plan.price, version: preview?.version }) });
      if (saved.preview) setPreview(saved.preview);
      else onSaved();
    } catch (err) {
      setPreview(null);
      setError(err.message || 'That did not save. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      {plan.repeats.length > 0 && (
        <Field label="How often">
          <Select value={repeat} disabled={busy} onChange={change(setRepeat)}>
            {REPEATS.filter(([value]) => value === plan.repeat || plan.repeats.includes(value)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
        </Field>
      )}
      {/* admin-ui-keep: money (which visits get the new price) */}
      <Field label="Price per visit ($)" help={moves ? undefined : `From the ${day(plan.from)} visit on.`} error={text.trim() && !valid ? 'Type a price, like 120 or 120.50.' : ''}>
        <Input autoComplete="off" inputMode="decimal" value={text} disabled={busy} onChange={change(setText)} />
      </Field>
      {preview && <NewDates preview={preview} />}
      <Button variant="primary" className="w-full !min-h-12" loading={busy} disabled={busy || !valid || (!moves && price === plan.price)} onClick={save}>{moves && !preview ? 'Next' : 'Save'}</Button>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </div>
  );
}

export default function PlanSheet({ service, onChanged, onClose }) {
  const path = `/admin/schedule/${encodeURIComponent(service.id)}/plan`;
  const { plan, error } = usePlan(path);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const finish = () => { setSaved(true); onChanged?.(); };
  return (
    <ToolSheet label="Plan" service={service} busy={busy} onClose={onClose}>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {saved && <ActionFeedback>The plan is changed. The office knows.</ActionFeedback>}
      {plan && !saved && <PlanForm path={path} plan={plan} busy={busy} setBusy={setBusy} onSaved={finish} />}
    </ToolSheet>
  );
}
