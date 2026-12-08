import { useState } from 'react';
import { MAX_RUN_MINUTES } from '@waves/irrigation-runtime';
import { Button, Field, Input, Select } from '../ui';

function CaptureFormBody({ minutes, headType, disabled, saving, saved, error, onMinutes, onHeadType, onSave }) {
  const canSave = !disabled && !saving && Boolean(minutes || headType);
  const label = saving ? 'Saving…' : (saved ? 'Saved to customer profile' : 'Save sprinkler settings');
  return (
    <div className="mt-2.5 grid gap-2.5">
      <Field label="Minutes per zone">
        <Input
          type="number"
          min="1"
          max={MAX_RUN_MINUTES}
          step="1"
          value={minutes}
          disabled={disabled || saving}
          onChange={(e) => onMinutes(e.target.value)}
          placeholder="e.g. 15"
        />
      </Field>
      <Field label="Head type">
        <Select value={headType} disabled={disabled || saving} onChange={(e) => onHeadType(e.target.value)}>
          <option value="">Not checked</option>
          <option value="spray">Spray</option>
          <option value="rotor">Rotor</option>
          <option value="spray_rotor">Spray + Rotor</option>
          <option value="drip">Drip</option>
        </Select>
      </Field>
      {error ? <div className="text-xs text-red-600">{error}</div> : null}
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
  const [minutes, setMinutes] = useState('');
  const [headType, setHeadType] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  if (!customerId || typeof request !== 'function') return null;

  const handleSave = async () => {
    setError('');
    setSaved(false);
    setSaving(true);
    try {
      await request('/admin/lawn-assessment/irrigation-capture', {
        method: 'POST',
        body: JSON.stringify({
          customerId,
          serviceId,
          irrigation_run_minutes: minutes === '' ? null : Number(minutes),
          irrigation_system_type: headType || null,
        }),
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
          minutes={minutes}
          headType={headType}
          disabled={locked}
          saving={saving}
          saved={saved}
          error={error}
          onMinutes={(v) => { setMinutes(v); setSaved(false); }}
          onHeadType={(v) => { setHeadType(v); setSaved(false); }}
          onSave={handleSave}
        />
      )}
    </div>
  );
}
