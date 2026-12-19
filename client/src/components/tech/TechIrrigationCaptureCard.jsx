import { useState } from 'react';
import { MAX_RUN_MINUTES } from '@waves/irrigation-runtime';
import { Button, Field, Input } from '../ui';

function CaptureFormBody({ inches, minutes, disabled, saving, saved, error, onInches, onMinutes, onSave }) {
  const canSave = !disabled && !saving && (inches.trim() !== '' || minutes.trim() !== '');
  const label = saving ? 'Saving…' : (saved ? 'Saved to customer profile' : 'Save sprinkler settings');
  return (
    <div className="mt-2.5 grid gap-2.5">
      <Field label="Inches per week">
        <Input
          type="number"
          inputMode="decimal"
          min="0"
          max="5"
          step="0.01"
          value={inches}
          disabled={disabled || saving}
          onChange={(e) => onInches(e.target.value)}
          placeholder="e.g. 0.75"
        />
      </Field>
      <Field label="Minutes per zone">
        <Input
          type="number"
          inputMode="numeric"
          min="1"
          max={MAX_RUN_MINUTES}
          step="1"
          value={minutes}
          disabled={disabled || saving}
          onChange={(e) => onMinutes(e.target.value)}
          placeholder="e.g. 15"
        />
      </Field>
      {error ? <div role="alert" className="text-xs text-red-600">{error}</div> : null}
      <Button type="button" variant="secondary" size="sm" disabled={!canSave} onClick={onSave}>
        {label}
      </Button>
    </div>
  );
}

export default function TechIrrigationCaptureCard({ service, request, locked = false }) {
  const customerId = service?.customerId || service?.customer_id || null;
  const serviceId = service?.id || null;
  const [open, setOpen] = useState(false);
  const [inches, setInches] = useState('');
  const [minutes, setMinutes] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  if (!customerId || typeof request !== 'function') return null;

  const handleSave = async () => {
    setError('');
    setSaved(false);
    setSaving(true);
    try {
      const payload = { customerId, serviceId };
      const inchesTrimmed = inches.trim();
      const minutesTrimmed = minutes.trim();
      if (inchesTrimmed !== '') payload.irrigation_inches_per_week = Number(inchesTrimmed);
      if (minutesTrimmed !== '') payload.irrigation_run_minutes = Number(minutesTrimmed);
      await request('/admin/lawn-assessment/irrigation-capture', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setSaved(true);
    } catch (err) {
      setError(err?.message || 'Could not save sprinkler settings');
    }
    setSaving(false);
  };

  const toggleText = saved ? 'Saved' : (open ? 'Hide' : 'Add');
  return (
    <div className="mt-3 rounded-lg border border-zinc-200 bg-white p-3">
      <button
        type="button"
        className="flex w-full items-center justify-between text-left text-ui-body font-medium text-zinc-900"
        onClick={() => setOpen((v) => !v)}
        disabled={locked}
      >
        <span>Sprinkler settings (optional)</span>
        <span className="text-xs text-zinc-500">{toggleText}</span>
      </button>
      {open && (
        <CaptureFormBody
          inches={inches}
          minutes={minutes}
          disabled={locked}
          saving={saving}
          saved={saved}
          error={error}
          onInches={(v) => { setInches(v); setSaved(false); }}
          onMinutes={(v) => { setMinutes(v); setSaved(false); }}
          onSave={handleSave}
        />
      )}
    </div>
  );
}
