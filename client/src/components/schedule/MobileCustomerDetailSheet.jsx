// client/src/components/schedule/MobileCustomerDetailSheet.jsx
//
// Full-screen mobile customer detail sheet for technicians. Opens from
// MobileAppointmentDetailSheet when a technician taps the Customer row
// (office users navigate straight to Customer 360).
//
// Read-only layout:
//   Top bar      — name and close
//   History      — 3-stat row (Visits / Last visit / First visit)
//   Contact      — Phone / Email / Address
//   Appointments — Upcoming / Previous tabs, repeating label (read-only)
//
// Data: one fetch to GET /admin/customers/:id.

import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button, Card, UiSurface } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import CallBridgeLink from '../admin/CallBridgeLink';
import { upcomingAppointments, previousAppointments } from './customerAppointments';
import { requestReason } from '../../lib/requestReason';

function fmtMonthDay(d) {
  if (!d) return '';
  const dt = new Date(typeof d === 'string' && d.length === 10 ? d + 'T12:00:00' : d);
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
}
function fmtMonthYear(d) {
  if (!d) return '';
  const dt = new Date(typeof d === 'string' && d.length === 10 ? d + 'T12:00:00' : d);
  return dt.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });
}
function fmtApptDate(d, time) {
  if (!d) return '';
  const dt = new Date(typeof d === 'string' && d.length === 10 ? d + 'T12:00:00' : d);
  const datePart = dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/New_York' });
  if (!time) return datePart;
  // "09:00:00" → "9:00 AM"
  const [hh, mm] = String(time).split(':').map(Number);
  const h12 = ((hh + 11) % 12) + 1;
  const ampm = hh >= 12 ? 'PM' : 'AM';
  const timePart = `${h12}:${String(mm || 0).padStart(2, '0')} ${ampm}`;
  return `${datePart} at ${timePart}`;
}
function customerDisplayName(c) {
  return [c?.firstName || c?.first_name, c?.lastName || c?.last_name].filter(Boolean).join(' ').trim();
}

export default function MobileCustomerDetailSheet({ customerId, focusServiceId = null, onClose }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [apptTab, setApptTab] = useState('upcoming');

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const focus = focusServiceId ? `?focusServiceId=${encodeURIComponent(focusServiceId)}` : '';
      const r = await adminFetch(`/admin/customers/${customerId}${focus}`);
      const d = await r.json();
      if (!r.ok) throw new Error(requestReason(d?.error, r.status));
      setData(d);
    } catch (e) { setErr(e.message); }
    finally { setLoading(false); }
  }, [customerId, focusServiceId]);

  useEffect(() => { if (customerId) load(); }, [customerId, load]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!customerId) return null;

  // Endpoint returns { customer: { firstName, lastName, email, phone,
  // address: {line1, city, state, zip}, ... }, services, scheduled, ... }
  // — note camelCase on customer + nested address.
  const c = !loading && !err ? data?.customer : null;

  // Visit stats come from the server (data.visitStats): distinct days with a
  // completed service record, over the whole history. Counting the capped
  // `services` rows here showed one stop's several appointments, sibling
  // records and not-yet-completed rows as separate visits.
  const { count, lastDate, firstDate } = data?.visitStats || {};

  // Upcoming reads the server's active-only list (data.upcomingScheduled);
  // data.scheduled is newest-first history and feeds the Previous tab.
  const upcomingAppts = upcomingAppointments(data);
  const previousAppts = previousAppointments(data);
  const apptList = apptTab === 'upcoming' ? upcomingAppts : previousAppts;

  return (
    <UiSurface
      density="touch"
      role="dialog"
      aria-label="Customer detail"
      className="ui-dialog fixed inset-0 z-[110] bg-surface-page text-ink-primary overflow-y-auto"
      style={{ WebkitOverflowScrolling: 'touch', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <header className="sticky top-0 z-10 bg-surface-card border-b border-[var(--border-default)] pt-[env(safe-area-inset-top,0px)]">
        <div className="mx-auto max-w-xl flex items-center justify-between gap-3 py-2 px-4">
          <h1 className="ui-record-title min-w-0 [overflow-wrap:anywhere]">{c ? customerDisplayName(c) || 'Unknown' : 'Customer detail'}</h1>
          <Button variant="ghost" onClick={onClose} aria-label="Close" className="ui-icon-action">
            <X size={22} aria-hidden="true" />
          </Button>
        </div>
      </header>

      <div className="mx-auto max-w-xl p-4 space-y-4 [overflow-wrap:anywhere]">
        {loading && <div role="status" className="py-10 text-center text-16 text-ink-secondary">Loading…</div>}
        {err && <div role="alert" className="py-10 text-center text-16 text-alert-fg">Couldn't load: {err}</div>}

        {c && (
          <>
            <Card className="grid grid-cols-[0.7fr_1fr_1.2fr] divide-x divide-[var(--border-default)] py-4 text-center">
              <StatCell label="Visits" value={count || 0} />
              <StatCell label="Last visit" value={fmtMonthDay(lastDate) || '—'} />
              <StatCell label="First visit" value={fmtMonthYear(firstDate) || '—'} />
            </Card>

            <CustomerContactFields c={c} customerId={customerId} />

            <CustomerAppointmentsSection
              apptTab={apptTab}
              setApptTab={setApptTab}
              apptList={apptList}
            />
          </>
        )}
      </div>
    </UiSurface>
  );
}

function CustomerContactFields({ c, customerId }) {
  const fullName = customerDisplayName(c);
  const addressText = (c.address?.line1 || c.address?.city)
    ? [c.address.line1, [c.address.city, c.address.state].filter(Boolean).join(', '), c.address.zip].filter(Boolean).join(', ')
    : '';
  if (!c.phone && !c.email && !addressText) return null;
  return (
    <Card className="px-4 divide-y divide-[var(--border-default)]">
      {c.phone && (
        <ContactRow label="Phone number">
          <CallBridgeLink phone={c.phone} customerIdHint={customerId} customerName={fullName} className="text-ink-primary font-medium underline underline-offset-4">{c.phone}</CallBridgeLink>
        </ContactRow>
      )}
      {c.email && (
        <ContactRow label="Email address">
          <a href={`mailto:${c.email}`} className="text-ink-primary font-medium underline underline-offset-4">{c.email}</a>
        </ContactRow>
      )}
      {addressText && (
        <ContactRow label="Address">
          <div>{addressText}</div>
        </ContactRow>
      )}
    </Card>
  );
}

function CustomerAppointmentsSection({ apptTab, setApptTab, apptList }) {
  return (
    <Card className="p-4">
      <h2 className="text-18 font-semibold mb-3">Appointments</h2>
      <div className="grid grid-cols-2 gap-2 mb-2">
        {['upcoming', 'previous'].map((k) => (
          <Button key={k} onClick={() => setApptTab(k)} aria-pressed={apptTab === k}>
            {k === 'upcoming' ? 'Upcoming' : 'Previous'}
          </Button>
        ))}
      </div>
      {apptList.length === 0 ? (
        <div className="text-ink-secondary pt-3 text-16">
          No {apptTab === 'upcoming' ? 'upcoming' : 'previous'} appointments
        </div>
      ) : (
        apptList.slice(0, 8).map((s) => (
          <div key={s.id} className="py-3 border-b border-[var(--border-default)] last:border-b-0 last:pb-0">
            <div className="text-16 font-semibold">{s.service_type || 'Appointment'}</div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-14 text-ink-secondary mt-1">
              <span>{fmtApptDate(s.scheduled_date, s.window_start)}</span>
              {s.is_recurring && <span className="font-medium">Repeating</span>}
            </div>
          </div>
        ))
      )}
    </Card>
  );
}

function StatCell({ label, value }) {
  return (
    <div className="min-w-0 px-1">
      <div className="text-14 text-ink-secondary">{label}</div>
      <div className="text-16 font-semibold mt-1 u-nums">{value}</div>
    </div>
  );
}

function ContactRow({ label, children }) {
  return (
    <div className="py-3 text-16">
      <div className="text-14 text-ink-secondary mb-1">{label}</div>
      {children}
    </div>
  );
}
