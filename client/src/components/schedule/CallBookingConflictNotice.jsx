// Shown on New Appointment when the server refused a create because the
// phone agent already booked the same service for this customer within a
// day of the date (409 duplicate_call_booking, admin-schedule POST /). Lists
// each existing visit with a link to open it, and "Book another anyway",
// which re-submits with an override naming exactly these visits.
import { Button } from '../ui';

// The service line the request collided with: the visit's own service, or
// an add-on on it ("Mosquito Control (add-on to General Pest Control)").
export function matchedLineLabel(visit) {
  const matched = visit.matchedService || visit.serviceType;
  return matched === visit.serviceType ? matched : `${matched} (add-on to ${visit.serviceType})`;
}

export default function CallBookingConflictNotice({ conflict, sectionRef, canSubmit, onBookAnother }) {
  if (!conflict) return null;
  return (
    <section ref={sectionRef} aria-label="Visit already booked by the phone agent" style={{ padding: 16, marginBottom: 16, border: '1px solid var(--border-default)', background: 'var(--surface-primary)', color: 'var(--text-primary)', borderRadius: 14, fontSize: 14, lineHeight: 1.5 }}>
      <div style={{ fontWeight: 600, color: 'var(--waves-ring-alert, var(--status-red, #b91c1c))' }}>The phone agent already booked this</div>
      {conflict.existingVisits?.map((visit) => (
        <div key={visit.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-default)' }}>
          <div>{matchedLineLabel(visit)} · {visit.scheduledDate} · {visit.windowStart || 'No time set'} · {visit.status}</div>
          <a href={`/admin/dispatch?tab=schedule&date=${encodeURIComponent(visit.scheduledDate)}&appointment=${encodeURIComponent(visit.id)}`}
            target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', minHeight: 44, color: 'var(--waves-ocean)', textDecoration: 'underline' }}>Open existing visit</a>
        </div>
      ))}
      <div style={{ marginTop: 12 }}>
        <Button density="comfortable" disabled={!canSubmit} onClick={onBookAnother}>
          Book another anyway
        </Button>
      </div>
    </section>
  );
}
