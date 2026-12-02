import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Field } from '../ui/Field';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '../ui/Table';
import { etDateString } from '../../lib/timezone';
import { dayLabel } from './payrollFormat';

// Reusable print technician slots (owner 2026-12-01, "build slots").
// Cards and door-hanger stickers carry a fixed seat tag (tech2 / Ref W2, tech3 / Ref W3).
// Assigning a seat by effective date routes commissions for leads on or after that date to
// the seat holder, while keeping earlier leads with the prior holder.

function holderSummary(slot) {
  if (!slot.currentHolder) return 'Unassigned';
  const name = slot.currentHolder.technicianName || 'Assigned technician';
  return `${name} (since ${dayLabel(slot.currentHolder.effectiveFrom)})`;
}

function upcomingSummary(slot) {
  if (!Array.isArray(slot.upcoming) || slot.upcoming.length === 0) return '';
  const next = slot.upcoming[0];
  const who = next.technicianId ? (next.technicianName || 'Assigned technician') : 'Unassigned';
  return `Scheduled: ${who} on ${dayLabel(next.effectiveFrom)}`;
}

function SlotCard({ slot, technicians, defaultDate, call, onChanged }) {
  const [technicianId, setTechnicianId] = useState(slot.currentHolder?.technicianId || '');
  const [effectiveFrom, setEffectiveFrom] = useState(defaultDate);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  async function save(event) {
    event.preventDefault();
    if (!effectiveFrom) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await call(`/print-slots/${encodeURIComponent(slot.slotCode)}/assignments`, {
        method: 'PUT',
        body: {
          technicianId: technicianId || null,
          effectiveFrom,
          note: note.trim() || null,
        },
      });
      if (!mountedRef.current) return;
      setNote('');
      setStatus(technicianId
        ? `Saved ${slot.label} starting ${dayLabel(effectiveFrom)}.`
        : `Vacated ${slot.label} starting ${dayLabel(effectiveFrom)}.`);
      await onChanged();
    } catch (failure) {
      if (mountedRef.current) setError(failure.message);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  async function remove(assignment) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await call(`/print-slots/assignments/${encodeURIComponent(assignment.id)}`, {
        method: 'DELETE',
      });
      if (!mountedRef.current) return;
      setStatus(`Removed the ${dayLabel(assignment.effectiveFrom)} entry from ${slot.label}.`);
      await onChanged();
    } catch (failure) {
      if (mountedRef.current) setError(failure.message);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  const upcoming = upcomingSummary(slot);
  const assignments = Array.isArray(slot.assignments) ? slot.assignments : [];

  return (
    <div className="grid gap-3 rounded-sm border-hairline border-zinc-200 p-3" data-testid={`print-slot-${slot.slotCode}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="m-0 text-ui-body font-medium text-zinc-900">
            {slot.label}
            {slot.mentionCode ? ` · Ref: ${slot.mentionCode}` : ''}
          </h3>
          <p className="m-0 text-ui-caption text-ink-secondary">
            Current holder: <strong className="font-medium text-zinc-900">{holderSummary(slot)}</strong>
            {upcoming ? ` · ${upcoming}` : ''}
          </p>
        </div>
        <span className="text-ui-caption text-ink-secondary">
          QR tag: <code>{slot.slotCode}</code>
        </span>
      </div>

      <form onSubmit={save} className="flex flex-wrap items-end gap-3" aria-label={`Assign ${slot.label}`}>
        <Field label={`Technician for ${slot.label}`}>
          <Select value={technicianId} onChange={event => setTechnicianId(event.target.value)} disabled={busy}>
            <option value="">Unassigned (vacate seat)</option>
            {technicians.map(tech => (
              <option key={tech.id} value={tech.id}>
                {tech.name}{tech.employmentStatus === 'prospective' ? ' (Not started)' : ''}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={`Effective date for ${slot.label}`} required>
          <Input
            type="date"
            value={effectiveFrom}
            onChange={event => setEffectiveFrom(event.target.value)}
            disabled={busy}
          />
        </Field>
        <Field label={`Note for ${slot.label}`}>
          <Input
            autoComplete="off"
            maxLength={200}
            placeholder="Optional (e.g. Route 2 start)"
            value={note}
            onChange={event => setNote(event.target.value)}
            disabled={busy}
          />
        </Field>
        <Button type="submit" disabled={busy || !effectiveFrom}>
          {busy ? 'Saving…' : 'Save slot'}
        </Button>
      </form>

      {status && <p role="status" className="m-0 text-ui-caption text-zinc-900">{status}</p>}
      {error && <p role="alert" className="m-0 text-ui-caption text-alert-fg">{error}</p>}

      {assignments.length > 0 && (
        <Table aria-label={`${slot.label} assignment history`}>
          <THead>
            <TR>
              <TH>Effective date</TH>
              <TH>Holder</TH>
              <TH>Note</TH>
              <TH><span className="sr-only">Actions</span></TH>
            </TR>
          </THead>
          <TBody>
            {assignments.map(entry => (
              <TR key={entry.id}>
                <TD>{dayLabel(entry.effectiveFrom)}</TD>
                <TD>
                  {entry.technicianId
                    ? (entry.technicianName || 'Assigned technician')
                    : <span className="text-ink-secondary">Unassigned</span>}
                </TD>
                <TD>{entry.note || ''}</TD>
                <TD>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => remove(entry)}
                  >
                    Remove
                  </Button>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}

export default function PrintSlotsPanel({ call }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const seqRef = useRef(0);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const load = useCallback(async () => {
    seqRef.current += 1;
    const seq = seqRef.current;
    setLoading(true);
    setError('');
    try {
      const result = await call('/print-slots');
      if (mountedRef.current && seq === seqRef.current) setData(result);
    } catch (failure) {
      if (mountedRef.current && seq === seqRef.current) setError(failure.message);
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, [call]);

  function openPanel() {
    setOpen(true);
    load();
  }

  const defaultDate = data?.today || etDateString(new Date());
  const slots = Array.isArray(data?.slots) ? data.slots : [];
  const technicians = Array.isArray(data?.technicians) ? data.technicians : [];

  return (
    <Card>
      <div className="grid gap-4 p-4">
        <header>
          <h2 className="m-0 text-18 font-medium text-zinc-900">Print card &amp; door-hanger slots</h2>
          <p className="m-0 mt-1 text-ui-caption text-ink-secondary">
            Assign each reusable card and sticker slot (Ref W2, Ref W3) to a W-2 technician by start date. Past leads stay with the earlier holder; new leads credit whoever holds the slot on that date.
          </p>
        </header>

        {!open && (
          <div>
            <Button variant="secondary" onClick={openPanel}>Manage print slots</Button>
          </div>
        )}

        {open && (
          <>
            {loading && !data && <p role="status" className="m-0 text-ui-caption text-ink-secondary">Loading print slots…</p>}
            {error && <p role="alert" className="m-0 text-ui-caption text-alert-fg">{error}</p>}
            {data && slots.length === 0 && <p className="m-0 text-ui-caption text-ink-secondary">No print slots configured.</p>}
            {slots.length > 0 && (
              <div className="grid gap-4">
                {slots.map(slot => (
                  <SlotCard
                    key={slot.slotCode}
                    slot={slot}
                    technicians={technicians}
                    defaultDate={defaultDate}
                    call={call}
                    onChanged={load}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
