// admin-ui-standard: v1
// "Customer will call - put on hold" (GATE_VISIT_HOLD, owner 2026-11-27). Shown on the visit sheet in both apps (the
// office's Dispatch and the technician's Today). A held visit leaves the route and gets no reminders until the office
// releases it. Hidden while the server's day feed says visitHold is off. Sends nothing to a customer.
import { useEffect, useState } from 'react';
import { Badge, Button, Textarea } from '../ui';
import { requestReason } from '../../lib/requestReason';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const HOLDABLE = ['pending', 'confirmed'];
const NOTE_MAX = 280;

async function holdFetch(path, body) {
  const r = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body || {}),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(requestReason(json?.error, r.status, 'POST'));
  return json;
}

export function OnHoldChip({ service }) {
  if (!service?.heldAt) return null;
  return <Badge data-testid="on-hold-chip" density="comfortable" tone="strong">On hold</Badge>;
}

function HoldConfirmPanel({ service, note, busy, error, onNoteChange, onConfirm, onCancel }) {
  return (
    <div data-testid="hold-confirm">
      <div className="text-16 font-medium text-ink-primary">
        Put {service.customerName || 'this visit'} on hold? The visit leaves the route and no reminder texts go out until the office releases it.
      </div>
      <label className="mt-3 block text-14 text-ink-secondary" htmlFor={`hold-note-${service.id}`}>Note</label>
      <Textarea
        id={`hold-note-${service.id}`}
        density="comfortable"
        value={note}
        maxLength={NOTE_MAX}
        onChange={(e) => onNoteChange(e.target.value)}
        rows={2}
        className="mt-1"
      />
      <div className="mt-4 flex flex-col gap-2">
        <Button density="comfortable" className="w-full" disabled={busy} onClick={onConfirm}>{busy ? 'Saving…' : 'Confirm hold'}</Button>
        <Button density="comfortable" variant="ghost" className="w-full" disabled={busy} onClick={onCancel}>Keep on route</Button>
      </div>
      {error && <div role="alert" className="mt-2 text-14 text-alert-fg">{error}</div>}
    </div>
  );
}

function useHoldActiveSync(active, onActiveChange) {
  useEffect(() => { onActiveChange?.(active); }, [active, onActiveChange]);
  useEffect(() => () => { onActiveChange?.(false); }, [onActiveChange]);
}

function ReleaseHoldPanel({ busy, error, onRelease }) {
  return (
    <div className="flex flex-col gap-2">
      <Button density="comfortable" className="w-full" disabled={busy} onClick={onRelease}>{busy ? 'Releasing…' : 'Release hold'}</Button>
      {error && <div role="alert" className="text-14 text-alert-fg">{error}</div>}
    </div>
  );
}

export default function VisitHoldControls({ service, enabled = false, adminActions = false, isStoredVisitGroup = false, onChanged, onActiveChange = null }) {
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useHoldActiveSync(confirming || busy || Boolean(error), onActiveChange);
  if (!enabled || !service?.id) return null;
  const held = !!service.heldAt;
  const holdable = !isStoredVisitGroup && HOLDABLE.includes(String(service.status || '').toLowerCase());

  const run = async (path, body) => {
    setBusy(true);
    setError('');
    try {
      await holdFetch(path, body);
      onChanged?.(service);
    } catch (err) {
      setError(err.message || 'Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (held) {
    if (!adminActions) return null;
    return <ReleaseHoldPanel busy={busy} error={error} onRelease={() => run(`/admin/schedule/${service.id}/hold/release`)} />;
  }
  if (!holdable) return null;
  if (!confirming) {
    return <Button density="comfortable" className="w-full" onClick={() => setConfirming(true)}>Customer will call - put on hold</Button>;
  }
  return (
    <HoldConfirmPanel
      service={service}
      note={note}
      busy={busy}
      error={error}
      onNoteChange={setNote}
      onConfirm={() => run(`/admin/schedule/${service.id}/hold`, { note: note.trim() })}
      onCancel={() => { setConfirming(false); setError(''); }}
    />
  );
}
