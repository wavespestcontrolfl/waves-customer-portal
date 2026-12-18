// client/src/components/schedule/MobileCustomerDetailSheet.jsx
//
// Full-screen mobile customer detail sheet. Opens from
// MobileAppointmentDetailSheet when the operator taps the Customer
// row, instead of navigating to /admin/customers (which dropped them
// out of the schedule context entirely).
//
// Layout mirrors Square's customer detail screen:
//   Top bar   — X close + Edit pill
//   Hero      — name + 3-stat row (Visits / Last visit / First visit)
//   Contact   — Phone / Email / Address, each as its own block
//   Payment   — saved cards on file (tap to remove in a follow-up PR)
//   Transactions — recent payments
//   Appointments — Upcoming / Previous tabs, repeating badge
//
// Data: one fetch to GET /admin/customers/:id (existing 16-table
// detail endpoint). We already hit this elsewhere, so the backend
// shape is stable.

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { adminFetch } from '../../lib/adminFetch';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import CallBridgeLink from '../admin/CallBridgeLink';
import { apptDateKey, upcomingAppointments, previousAppointments } from './customerAppointments';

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
function money(n) {
  const v = Number(n || 0);
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function customerDisplayName(c) {
  return [c?.firstName || c?.first_name, c?.lastName || c?.last_name].filter(Boolean).join(' ').trim();
}

export default function MobileCustomerDetailSheet({ customerId, focusServiceId = null, adminActions = true, onClose, onOpenVisit, withSavedNote }) {
  const navigate = useNavigate();
  const canAdmin = useIsStaffAdmin() && adminActions;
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
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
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
  // address: {line1, city, state, zip}, ... }, services, scheduled,
  // payments, cards, ... } — note camelCase on customer + nested address.
  const c = data?.customer || null;
  const payments = data?.payments || [];

  // Visit stats come from the server (data.visitStats): distinct days with a
  // completed service record, over the whole history. Counting the capped
  // `services` rows here showed one stop's several appointments, sibling
  // records and not-yet-completed rows as separate visits.
  const visitCount = data?.visitStats?.count || 0;
  const lastVisitAt = data?.visitStats?.lastDate || null;
  const firstVisitAt = data?.visitStats?.firstDate || null;

  // Upcoming reads the server's active-only list (data.upcomingScheduled);
  // data.scheduled is newest-first history and feeds the Previous tab.
  const upcomingAppts = upcomingAppointments(data);
  const previousAppts = previousAppointments(data);
  const apptList = apptTab === 'upcoming' ? upcomingAppts : previousAppts;

  // Transactions: sum payments with status paid/refunded, most recent first.
  const txns = [...payments]
    .filter((p) => ['paid', 'refunded'].includes(p.status))
    .sort((a, b) => String(b.payment_date || b.created_at).localeCompare(String(a.payment_date || a.created_at)))
    .slice(0, 10);

  return (
    <div
      role="dialog"
      aria-label="Customer detail"
      className="fixed inset-0 z-[110] bg-surface-page overflow-y-auto"
      style={{ WebkitOverflowScrolling: 'touch' }}
    >
      {/* Top bar */}
      <div
        className="sticky top-0 bg-surface-page flex items-center justify-between gap-3 px-4 border-b border-hairline border-zinc-200"
        style={{ height: 'calc(64px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="inline-flex items-center justify-center rounded-full bg-white border border-hairline border-zinc-200 text-ink-primary u-focus-ring"
          style={{ width: 44, height: 44, fontSize: 20, lineHeight: 1 }}
        >
          ✕
        </button>
        {canAdmin && (
          <button
            type="button"
            onClick={() => { if (c?.id) navigate(`/admin/customers?customerId=${encodeURIComponent(c.id)}`); }}
            aria-label="Edit customer"
            className="appearance-none border-0 rounded-full bg-[#ffd700] text-[#04395e] font-medium u-focus-ring"
            style={{ height: 44, padding: '0 26px', fontSize: 15 }}
          >
            Edit
          </button>
        )}
      </div>

      <div className="px-5 py-6 mx-auto" style={{ maxWidth: 560 }}>
        {loading && <div className="py-10 text-center text-13 text-ink-secondary">Loading…</div>}
        {err && <div className="py-10 text-center text-13 text-alert-fg">Couldn't load: {err}</div>}

        {!loading && !err && c && (
          <>
            {/* Name */}
            <h1
              className="text-ink-primary"
              style={{ fontSize: 32, fontWeight: 500, lineHeight: 1.1, margin: '4px 0 20px' }}
            >
              {customerDisplayName(c) || 'Unknown'}
            </h1>

            {/* Stat row — Visits | Last visit | First visit */}
            <section
              className="flex items-stretch"
              style={{ gap: 14, paddingBottom: 24, borderBottom: '6px solid #F4F4F5', marginBottom: 24 }}
            >
              <StatCell label="Visits" value={visitCount || 0} />
              <div style={{ width: 1, background: '#E4E4E7' }} />
              <StatCell label="Last visit" value={lastVisitAt ? fmtMonthDay(lastVisitAt) : '—'} />
              <div style={{ width: 1, background: '#E4E4E7' }} />
              <StatCell label="First visit" value={firstVisitAt ? fmtMonthYear(firstVisitAt) : '—'} />
            </section>

            {/* View full profile — office-only (/admin/customers is admin-only
                and redirects technicians). */}
            {adminActions && (
              <button
                type="button"
                onClick={() => navigate(`/admin/customers?customerId=${encodeURIComponent(c.id)}`)}
                className="w-full rounded-full bg-white border border-hairline border-zinc-200 text-ink-primary font-medium u-focus-ring"
                style={{ padding: '13px 20px', fontSize: 15, marginBottom: 24 }}
              >
                View full profile
              </button>
            )}

            <CustomerContactFields c={c} customerId={customerId} />

            {/* Payment on file — office-only and only rendered when cards were
                actually returned (never falsely prints "None saved" when omitted). */}
            <PaymentOnFileSection adminActions={canAdmin} rawCards={data?.cards} />

            {/* Transactions — office-only money history */}
            <CustomerTransactionsSection adminActions={canAdmin} txns={txns} />

            <CustomerAppointmentsSection
              apptTab={apptTab}
              setApptTab={setApptTab}
              apptList={apptList} onOpenVisit={onOpenVisit} withSavedNote={withSavedNote}
              adminActions={canAdmin}
              onViewAll={() => navigate(`/admin/customers?customerId=${encodeURIComponent(c.id)}`)}
            />
          </>
        )}
      </div>
    </div>
  );
}

function CustomerContactFields({ c, customerId }) {
  const fullName = customerDisplayName(c);
  const addressText = (c.address?.line1 || c.address?.city)
    ? [c.address.line1, [c.address.city, c.address.state].filter(Boolean).join(', '), c.address.zip].filter(Boolean).join(', ')
    : '';
  return (
    <>
      {c.phone && (
        <ContactRow label="Phone number">
          <CallBridgeLink phone={c.phone} customerIdHint={customerId} customerName={fullName} className="text-ink-primary" style={{ fontSize: 17 }}>{c.phone}</CallBridgeLink>
        </ContactRow>
      )}
      {c.email && (
        <ContactRow label="Email address">
          <a href={`mailto:${c.email}`} className="text-ink-primary" style={{ fontSize: 17, wordBreak: 'break-word' }}>{c.email}</a>
        </ContactRow>
      )}
      {addressText && (
        <ContactRow label="Address">
          <div style={{ fontSize: 17 }}>{addressText}</div>
        </ContactRow>
      )}
    </>
  );
}

function CustomerTransactionsSection({ adminActions, txns }) {
  if (!adminActions || txns.length === 0) return null;
  return (
    <Section title="Transactions" bottomBorder>
      {txns.map((p) => (
        <div key={p.id} className="flex items-start gap-3 py-3 border-b border-hairline border-zinc-100 last:border-b-0">
          <div
            className="inline-flex items-center justify-center rounded-sm bg-white border border-hairline border-zinc-200 text-ink-tertiary flex-shrink-0"
            style={{ width: 40, height: 40 }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
              <rect x="2" y="5" width="20" height="14" rx="2" />
              <line x1="2" y1="10" x2="22" y2="10" />
            </svg>
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-ink-primary" style={{ fontSize: 16, fontWeight: 500 }}>
              {money(p.amount)} {p.status === 'refunded' ? 'Refund at' : 'Purchase at'} Waves Pest Control
            </div>
            <div className="text-ink-secondary" style={{ fontSize: 13, marginTop: 2 }}>
              {fmtMonthDay(p.payment_date || p.created_at)}
            </div>
          </div>
        </div>
      ))}
    </Section>
  );
}

function PaymentOnFileSection({ adminActions, rawCards }) {
  if (!adminActions || !Array.isArray(rawCards)) return null;
  return (
    <Section title="Payment on file" bottomBorder>
      {rawCards.length === 0 ? (
        <div className="text-ink-tertiary" style={{ fontSize: 15 }}>None saved</div>
      ) : (
        rawCards.map((pm) => (
          <div
            key={pm.id}
            className="flex items-center gap-3 py-2"
            style={{ fontSize: 17 }}
          >
            <div
              className="inline-flex items-center justify-center rounded-sm bg-white border-hairline border-zinc-200 text-ink-primary font-medium"
              style={{ width: 40, height: 28, fontSize: 11, letterSpacing: '0.04em' }}
            >
              {(pm.card_brand || '').toUpperCase().slice(0, 5)}
            </div>
            <div className="flex-1">
              {(pm.card_brand || 'Card')[0].toUpperCase() + (pm.card_brand || 'card').slice(1)} {pm.last_four}
              {pm.is_default && <span className="text-ink-tertiary" style={{ fontSize: 13 }}> · default</span>}
            </div>
          </div>
        ))
      )}
    </Section>
  );
}

function AppointmentRow({ service, onOpen, children }) {
  const date = apptDateKey(service.scheduled_date);
  const className = "flex w-full items-center gap-3 py-3 border-b border-hairline border-zinc-100 last:border-b-0";
  if (!onOpen || !service.id || !date) return <div className={className}>{children}</div>;
  return (
    <button type="button" className={className + " appearance-none cursor-pointer border-x-0 border-t-0 bg-transparent px-0 text-left u-focus-ring"}
      onClick={() => onOpen({ id: service.id, scheduledDate: date })}>
      {children}
      <span className="rounded-full bg-[#ffd700] px-3 py-2 text-14 font-medium text-[#04395e]">View</span>
    </button>
  );
}

function CustomerAppointmentsSection({ apptTab, setApptTab, apptList, adminActions, onViewAll, onOpenVisit, withSavedNote }) {
  return (
    <section style={{ paddingTop: 24 }}>
      <h2 className="text-ink-primary" style={{ fontSize: 20, fontWeight: 500, margin: '0 0 14px' }}>
        Appointments
      </h2>
      <div className="flex items-center border-b border-hairline border-zinc-200" style={{ marginBottom: 14 }}>
        {['upcoming', 'previous'].map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setApptTab(k)}
            aria-pressed={apptTab === k}
            className={`appearance-none border-0 u-focus-ring ${apptTab === k ? 'text-ink-primary' : 'text-ink-secondary'}`}
            style={{
              padding: '10px 14px', fontSize: 16, fontWeight: apptTab === k ? 700 : 500,
              borderBottom: apptTab === k ? '2px solid #0077b6' : '2px solid transparent',
              background: 'none',
            }}
          >
            {k === 'upcoming' ? 'Upcoming' : 'Previous'}
          </button>
        ))}
      </div>
      {apptList.length === 0 ? (
        <div className="text-ink-tertiary py-4" style={{ fontSize: 15 }}>
          No {apptTab === 'upcoming' ? 'upcoming' : 'previous'} appointments
        </div>
      ) : (
        apptList.slice(0, 8).map((s) => (
          <AppointmentRow key={s.id} service={s} onOpen={adminActions && apptTab === 'upcoming' && onOpenVisit ? (visit) => withSavedNote(() => onOpenVisit(visit)) : null}>
            <div
              className="inline-flex items-center justify-center rounded-sm bg-white border border-hairline border-zinc-200 text-ink-tertiary flex-shrink-0"
              style={{ width: 40, height: 40 }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
                <rect x="3" y="4" width="18" height="18" rx="2" />
                <line x1="3" y1="10" x2="21" y2="10" />
                <line x1="8" y1="2" x2="8" y2="6" />
                <line x1="16" y1="2" x2="16" y2="6" />
              </svg>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-start justify-between gap-2">
                <div className="text-ink-primary line-clamp-2" style={{ fontSize: 16, fontWeight: 500 }}>
                  {s.service_type || 'Appointment'}
                </div>
                {s.is_recurring && (
                  <span
                    className="inline-flex items-center rounded-full bg-white border border-hairline border-zinc-200 text-ink-secondary flex-shrink-0"
                    style={{ fontSize: 12, padding: '4px 10px', fontWeight: 500 }}
                  >
                    Repeating
                  </span>
                )}
              </div>
              <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>
                {fmtApptDate(s.scheduled_date, s.window_start)}
              </div>
            </div>
          </AppointmentRow>
        ))
      )}
      {adminActions && apptList.length > 8 && (
        <button
          type="button"
          onClick={onViewAll}
          className="text-ink-primary"
          style={{ fontSize: 16, fontWeight: 500, marginTop: 16, padding: '8px 0', background: 'none' }}
        >
          View all
        </button>
      )}
    </section>
  );
}
function StatCell({ label, value }) {
  return (
    <div className="flex-1 min-w-0">
      <div className="text-ink-secondary" style={{ fontSize: 13, fontWeight: 500, marginBottom: 4 }}>{label}</div>
      <div className="text-ink-primary truncate" style={{ fontSize: 22, fontWeight: 500, lineHeight: 1.1 }}>{value}</div>
    </div>
  );
}

function ContactRow({ label, children }) {
  return (
    <div style={{ paddingBottom: 16, marginBottom: 16, borderBottom: '1px solid #E4E4E7' }}>
      <div className="text-ink-primary" style={{ fontSize: 17, fontWeight: 500, marginBottom: 4 }}>{label}</div>
      {children}
    </div>
  );
}

function Section({ title, children, bottomBorder = false }) {
  return (
    <section
      style={{
        paddingTop: 8,
        paddingBottom: 16,
        borderBottom: bottomBorder ? '6px solid #F4F4F5' : 'none',
        marginBottom: bottomBorder ? 16 : 0,
      }}
    >
      <h2 className="text-ink-primary" style={{ fontSize: 20, fontWeight: 500, margin: '0 0 10px' }}>
        {title}
      </h2>
      {children}
    </section>
  );
}
