// client/src/components/tech/FollowUpVisitCard.jsx
//
// "Follow-up visit" in the Follow-Up & Review composer (owner 2026-12-20): book a re-service or any
// other visit for this customer without leaving Complete Service, then let a follow-up text name it.
// Booking is the New Appointment form itself (CreateAppointmentModal), opened for this customer: its
// date picker, the route's best times, the $0 re-service and every price rule are that form's own.
// What the text says about the visit is the server's line (GET /admin/dispatch/:id/followup-visit-line),
// never typed here; the completion re-derives it and refuses a visit that left the schedule.
import React, { Suspense, useId, useState } from 'react';
import { formatETDateOnly } from '../../lib/timezone';
import { Button, Checkbox } from '../ui';
import { lazyPanel } from '../LazyPanel';

const CreateAppointmentModal = lazyPanel(() => import('../schedule/CreateAppointmentModal'), { dialog: 'New appointment' });
const VISIT_DAY = { weekday: 'short', month: 'short', day: 'numeric' };

// The booked visit the composer holds ({ id, line, date, noun }), and the read that fills it.
export function useFollowUpVisit({ meta, request }) {
  const [visit, setVisit] = useState(null);
  const [status, setStatus] = useState({ state: 'idle', message: '' });
  const adopt = async (appointment) => {
    if (!appointment?.id || !meta?.serviceId || typeof request !== 'function') return;
    setStatus({ state: 'reading', message: '' });
    try {
      const answer = await request(`/admin/dispatch/${meta.serviceId}/followup-visit-line?visitId=${encodeURIComponent(appointment.id)}`);
      setVisit({ id: answer.visitId, line: answer.line, date: answer.date, noun: answer.noun });
      setStatus({ state: 'idle', message: '' });
    } catch (err) {
      setVisit(null);
      setStatus({ state: 'failed', message: `Booked, but the visit could not be read back for the text. ${err?.message || ''}`.trim() });
    }
  };
  return { visit, status, adopt, clear: () => { setVisit(null); setStatus({ state: 'idle', message: '' }); } };
}

export function FollowUpVisitCard({ meta, followUpVisit, disabled }) {
  const [open, setOpen] = useState(false);
  const { visit, status, adopt } = followUpVisit;
  if (!meta?.customer?.id || !meta.serviceId) return null;
  const booked = (appointment, outcome = {}) => {
    if (!outcome.background) setOpen(false);
    adopt(appointment);
  };
  return (
    <div className="tech-wrapup-block tech-followup-card" aria-label="Follow-up visit">
      <span className="tech-product-editor-label" style={{ marginBottom: 0 }}>Follow-up visit</span>
      {visit ? (
        <div className="tech-followup-queued" role="status">
          <span className="tech-followup-queued-date">{`Booked · ${formatETDateOnly(visit.date, VISIT_DAY)}`}</span>
          <span className="tech-visit-muted">{visit.line}</span>
        </div>
      ) : (
        <p className="tech-visit-muted">Book a re-service or another visit for this customer. Best times come from the route.</p>
      )}
      {status.state === 'failed' && <p className="tech-followup-err" role="alert">{status.message}</p>}
      <div>
        <Button type="button" variant="secondary" className="tech-visit-action tech-followup-add" disabled={disabled || status.state === 'reading'} onClick={() => setOpen(true)}>
          {visit ? 'Book another visit' : '+ Add a follow-up visit'}
        </Button>
      </div>
      {open && (
        <Suspense fallback={null}>
          <CreateAppointmentModal defaultCustomer={meta.customer} onClose={() => setOpen(false)} onCreated={booked} />
        </Suspense>
      )}
    </div>
  );
}

// "Add the visit to this text" on one follow-up row: on, the row carries the booked visit and its text ends with the line.
export function VisitLineSwitch({ row, visit, disabled, onChange }) {
  const labelId = useId();
  if (!row) return null;
  const on = Boolean(row.visit?.id);
  return (
    <div className="ui-choice-label tech-visit-choice tech-wrapup-toggle-row">
      <Checkbox
        className="tech-visit-checkbox"
        checked={on}
        disabled={disabled || (!visit && !on)}
        aria-labelledby={labelId}
        onChange={(e) => onChange(e.target.checked ? visit : null)}
      />
      <span id={labelId} className="tech-wrapup-toggle-label">
        Add the visit to this text
        <span className="tech-visit-muted tech-wrapup-hint">
          {visit || on ? 'Waves writes the visit line. The text is cancelled if the visit moves or is cancelled first.' : 'Add a follow-up visit first.'}
        </span>
      </span>
    </div>
  );
}
