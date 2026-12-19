import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useInRouterContext } from 'react-router-dom';
import { MoreHorizontal, X } from 'lucide-react';
import { adminFetch } from '../../lib/adminFetch';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import CancelFeeNotice from './CancelFeeNotice';
import SkipVisitOption from './SkipVisitOption';
import { TIMEZONE } from '../../lib/timezone';
import { appointmentHistory as buildAppointmentHistory } from './customerAppointments';
import CallBridgeLink from '../admin/CallBridgeLink';
import { canRescheduleVisit } from './visitActions';
import { siblingCoverageCopy } from '../../lib/siblingInvoiceCoverage';
import { ScheduleAccessSection } from './ScheduleAccess';
import { OnSiteContactSection } from './OnSiteContactRow';

function money(value) {
  const n = Number(value || 0);
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function parseMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = hhmm.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function fmtTime(hhmm) {
  const minutes = parseMinutes(hhmm);
  if (minutes == null) return '';
  const h24 = Math.floor(minutes / 60);
  const mm = String(minutes % 60).padStart(2, '0');
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'AM' : 'PM';
  return `${h12}:${mm} ${ap}`;
}

function fmtWindow(service) {
  const start = fmtTime(service?.windowStart);
  const end = fmtTime(service?.windowEnd);
  if (start && end) return `${start} – ${end}`;
  return service?.windowDisplay || start || '';
}

function fmtDuration(service) {
  if (service?.estimatedDuration) return `${service.estimatedDuration} mins`;
  const start = parseMinutes(service?.windowStart);
  const end = parseMinutes(service?.windowEnd);
  if (start == null || end == null || end <= start) return '';
  return `${end - start} mins`;
}

function fmtDateLong(value) {
  if (!value) return '';
  const iso = String(value).split('T')[0];
  const date = new Date(iso + 'T12:00:00Z');
  return date.toLocaleDateString('en-US', {
    timeZone: TIMEZONE,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function fmtApptDate(date, time) {
  const dateText = fmtDateLong(date);
  const timeText = fmtTime(time);
  return [dateText, timeText].filter(Boolean).join(', ');
}

function addressText(c, fallback) {
  if (fallback) return fallback;
  const a = c?.address || {};
  return [
    a.line1,
    [a.city, a.state].filter(Boolean).join(', '),
    a.zip,
  ].filter(Boolean).join(' ');
}

function sidebarMessagesHref(phone, customerId, officeActions) {
  const base = `/admin/communications?phone=${encodeURIComponent(phone)}`;
  return officeActions || !customerId
    ? base
    : `${base}&customerId=${encodeURIComponent(customerId)}&thread=${encodeURIComponent(customerId)}`;
}

function sidebarCancelScopes(officeActions) {
  return officeActions
    ? [
      ['this_only', 'This appointment only'],
      ['following', 'This and following appointments'],
      ['series', 'All appointments in series'],
    ]
    : [['this_only', 'This appointment only']];
}

function SidebarPaymentOnFileSection({ show, cards }) {
  if (!show) return null;
  return (
    <Section title="Payment on file">
      {cards.length === 0 ? (
        <div className="text-14 text-ink-secondary">None saved</div>
      ) : cards.map((card) => (
        <div key={card.id} className="flex items-center justify-between py-2 border-b border-hairline border-zinc-100 last:border-b-0">
          <span className="text-14 text-zinc-900">{card.card_brand || 'Card'} ending {card.last_four}</span>
          {card.is_default && <span className="text-12 text-ink-tertiary">Default</span>}
        </div>
      ))}
    </Section>
  );
}

function Section({ title, children }) {
  return (
    <section className="border-t border-hairline border-zinc-200 py-5">
      <h2 className="text-16 font-medium text-zinc-900 mb-3">{title}</h2>
      {children}
    </section>
  );
}

export default function ScheduleCustomerSidebar({
  service,
  onClose,
  onEdit,
  onBookNext,
  onSavedNote,
  onCancel,
  onOpenCustomer360,
  // Optional: opens the smart-slot Reschedule modal (suggested on-route
  // dates). Menu item renders only when the host page wires it.
  onReschedule, onMessageOnSite,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [note, setNote] = useState(service?.notes || '');
  const [savingNote, setSavingNote] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showCancelModal, setShowCancelModal] = useState(false);
  const [cancelScope, setCancelScope] = useState('this_only');
  const [notificationType, setNotificationType] = useState('text');
  const [notificationMessage, setNotificationMessage] = useState('');
  const [cancelling, setCancelling] = useState(false);
  // Book next, Edit, Take payment, Payment on file, and series cancel scopes
  // are office-only: their routes refuse a technician, and /admin/invoices
  // bounces one to Today.
  const officeActions = useIsStaffAdmin();
  const inRouter = useInRouterContext();

  useEffect(() => {
    setNote(service?.notes || '');
    setSavedNote(false);
  }, [service?.id, service?.notes]);

  useEffect(() => {
    if (!service?.customerId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    const focus = service.id ? `?focusServiceId=${encodeURIComponent(service.id)}` : '';
    adminFetch(`/admin/customers/${service.customerId}${focus}`)
      .then(async (r) => {
        const json = await r.json();
        if (!r.ok) throw new Error(json?.error || `HTTP ${r.status}`);
        if (!cancelled) setData(json);
      })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load customer'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [service?.customerId, service?.id]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const c = data?.customer || {};
  const payments = data?.payments || [];
  const cards = data?.cards || [];

  // Display-only preview (nothing here feeds a charge or invoice mint). For
  // an unpriced visit, monthlyRate is only ever the right fallback for a
  // monthly-membership customer — everywhere else (per_application's own
  // acceptance fee, a plain per_visit/one_time lane, sibling-covered
  // first-application visits…) the AUTHORITATIVE amount is the visit's own
  // resolved billingLane.prediction, computed server-side by the exact same
  // predictCompletionBilling / completionInvoiceAmount (billing-lane.js)
  // completion itself uses — never re-derived locally, so this can't drift
  // from what completion actually bills (mirrors the CompletionPanel /
  // detail-sheet / checkout-sheet fix). c.billingMode is the customer
  // record's raw column, used only as a last-resort fallback when the visit
  // payload carries no billingLane at all (older cached payloads).
  // A 'prepaid' kind's amount is what was ALREADY collected out of band —
  // informational (BillingLaneCard's own "already paid $X" line), never a
  // balance still due — so it reads as $0 here, matching the detail sheet
  // and CompletionPanel (codex pre-push P1: displayed the prepaid figure
  // itself as "Total" above the Take-payment action).
  // Positive-price precedence — matches completionInvoiceAmount /
  // predictCompletionBilling (server/services/billing-lane.js), which both
  // treat `estimatedPrice != null && Number(estimatedPrice) > 0` as "this
  // visit has its own authoritative price," never a bare != null. A
  // stamped 0 means the SAME server resolver already fell through to the
  // per-application fee / rate for this row's own prediction, so a $0
  // estimatedPrice must defer to the prediction exactly like a null one
  // does (mirrors the MobileCheckoutSheet / detail-sheet / CompletionPanel
  // fix — codex pre-push P1).
  const rawPrice = service?.estimatedPrice != null ? Number(service.estimatedPrice) : null;
  const hasOwnPrice = rawPrice != null && rawPrice > 0;
  // `billingLane.siblingCoverage` (billing-lane.js siblingCoverageForSchedule)
  // is the ONE canonical per-visit collection verdict the server computes
  // (owner decision — narrow + fail closed). A 'review' verdict carries a
  // null amount — the mint resolver (resolveScheduledServiceCharge,
  // admin-schedule.js) refuses to charge this visit at all until the
  // combined-trip invoice is reconciled. `Number(null) || 0` alone renders
  // an ordinary $0.00 Total with no explanation, which reads as "nothing to
  // collect" rather than "go resolve this" — surface the review state
  // explicitly (mirrors MobileAppointmentDetailSheet / MobileCheckoutSheet /
  // BillingLaneCard).
  const siblingNeedsReview = service?.billingLane?.siblingCoverage?.state === 'review';
  // A 'collect_on_combined_invoice' verdict must not read as a silent $0
  // total — the combined trip invoice still has a real balance due.
  // siblingCoverageCopy is pure copy formatting of the server verdict, never
  // its own classifier.
  const siblingCoverage = service?.billingLane?.prediction?.kind === 'covered_sibling_invoice'
    ? siblingCoverageCopy(service.billingLane.siblingCoverage, {
      siblingServiceType: service.billingLane.prediction?.siblingServiceType || null,
    })
    : null;
  const basePrice = hasOwnPrice
    ? rawPrice
    : service?.billingLane
      ? (service.billingLane.prediction?.kind === 'prepaid'
        ? 0
        : Number(service.billingLane?.prediction?.amount) || 0)
      : (!!c.billingMode && c.billingMode !== 'monthly_membership' ? 0 : Number(c.monthlyRate || 0));
  const appointmentAddons = Array.isArray(service?.serviceAddons) ? service.serviceAddons : [];
  const appointmentAddonTotal = Math.round(
    appointmentAddons.reduce((sum, addon) => sum + (Number(addon.estimatedPrice) || 0), 0) * 100
  ) / 100;
  const splitAppointmentAddons = appointmentAddons.length > 0 && appointmentAddonTotal > 0 && appointmentAddonTotal < basePrice;
  const baseServicePrice = splitAppointmentAddons
    ? Math.max(0, Math.round((basePrice - appointmentAddonTotal) * 100) / 100)
    : basePrice;
  const baseServiceLabel = splitAppointmentAddons
    ? (service?.serviceType || 'Service')
    : (service?.serviceTypeDisplay || service?.serviceType || 'Service');
  const total = Math.max(0, basePrice);
  const timeWindow = fmtWindow(service);
  const duration = fmtDuration(service);
  const address = addressText(c, service?.address);
  const phone = service?.customerPhone || c.phone || '';
  const email = c.email || '';
  const noteRedacted = Boolean(service?.notesRedacted);
  const noteDirty = !noteRedacted && (service?.notes || '') !== note;
  const customerFirstName = (service?.customerName || `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'customer').split(' ')[0];
  const customerDisplayName = service?.customerName || `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'Customer';
  // Legacy series rows carry recurring_pattern without is_recurring; the
  // dispatch status route accepts either as series evidence.
  const canCancelSeries = !!(service?.isRecurring || service?.recurringPattern);
  const canCancelAppointment = !['completed', 'skipped', 'cancelled'].includes(String(service?.status || '').toLowerCase());
  // Stricter than the cancel gate: SmartRebooker.reschedule 409s a no_show
  // (terminal) — the menu must not offer a reschedule that can never work.
  const canRescheduleAppointment = canRescheduleVisit(service);

  const appointmentHistory = useMemo(() => {
    const currentId = service?.id;
    return buildAppointmentHistory(data, 8, { currentId })
      .map((item) => ({ ...item, isCurrent: item.id === currentId }));
  }, [data, service?.id]);

  const saveNote = async () => {
    if (!service?.id || !noteDirty) return;
    setSavingNote(true);
    try {
      const r = await adminFetch(`/admin/dispatch/${service.id}/note`, {
        method: 'PATCH',
        body: { notes: note },
      });
      if (!r.ok) {
        const json = await r.json().catch(() => ({}));
        throw new Error(json?.error || `HTTP ${r.status}`);
      }
      setSavedNote(true);
      onSavedNote?.(service, note);
    } catch (err) {
      window.alert('Failed to save note: ' + err.message);
    } finally {
      setSavingNote(false);
    }
  };

  const cancelAppointment = async () => {
    if (!service?.id || cancelling) return;
    if (!canCancelAppointment) return;
    if (cancelScope !== 'this_only' && !canCancelSeries) return;
    // Busy BEFORE the async card-hold preview — a slow preview must not
    // leave the cancel button active for a re-entrant click.
    setCancelling(true);
    // Card-hold visits inside the late-cancel window: ask whether this is a
    // business-initiated cancel (waive the fee) before committing.
    const { proceed, waiveCardHoldFee } = await confirmCardHoldFeeChoice(service.id, { scope: cancelScope });
    if (!proceed) { setCancelling(false); return; }
    try {
      const reasonParts = [];
      if (notificationType !== 'none') reasonParts.push(`Notification requested: ${notificationType.replace('_', ' ')}`);
      if (notificationMessage.trim()) reasonParts.push(`Message: ${notificationMessage.trim()}`);
      const notifyCustomer = notificationType === 'text';
      const r = await adminFetch(`/admin/dispatch/${service.id}/status`, {
        method: 'PUT',
        body: {
          status: 'cancelled',
          scope: cancelScope,
          notes: reasonParts.join('\n') || 'Cancelled from appointment sidebar',
          notifyCustomer,
          waiveCardHoldFee,
        },
      });
      if (!r.ok) {
        const json = await r.json().catch(() => ({}));
        throw new Error(json?.error || `HTTP ${r.status}`);
      }
      onCancel?.(service);
    } catch (err) {
      window.alert('Failed to cancel appointment: ' + err.message);
    } finally {
      setCancelling(false);
    }
  };

  if (!service) return null;

  return createPortal(
    <div className="fixed inset-0 z-[1000] pointer-events-none font-sans">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="pointer-events-auto fixed inset-0 bg-black/10"
      />
      <aside
        className="pointer-events-auto fixed right-0 top-0 h-[100dvh] max-h-[100dvh] w-full max-w-[430px] bg-white shadow-2xl border-l border-hairline border-zinc-200 overflow-y-auto box-border pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
        aria-label="Appointment details"
      >
        <div className="sticky top-0 z-10 bg-white border-b border-hairline border-zinc-200 px-5 py-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {officeActions && (
              <>
                <button
                  type="button"
                  onClick={() => onBookNext?.(service)}
                  className="h-9 px-3 rounded-sm bg-zinc-900 text-white text-12 font-medium uppercase tracking-label u-focus-ring"
                >
                  Book next
                </button>
                <button
                  type="button"
                  onClick={() => onEdit?.(service)}
                  className="h-9 px-3 rounded-sm bg-white border-hairline border-zinc-300 text-zinc-900 text-12 font-medium uppercase tracking-label u-focus-ring"
                >
                  Edit
                </button>
              </>
            )}
          </div>
          <div className="relative flex items-center gap-2">
            {canCancelAppointment && (
              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                aria-label="More appointment actions"
                aria-expanded={menuOpen}
                className="h-9 w-9 inline-flex items-center justify-center rounded-sm bg-white border-hairline border-zinc-300 text-zinc-900 u-focus-ring"
              >
                <MoreHorizontal size={18} strokeWidth={1.75} />
              </button>
            )}
            {canCancelAppointment && menuOpen && (
              <div className="absolute right-11 top-10 z-20 w-56 rounded-sm border-hairline border-zinc-200 bg-white py-1 shadow-xl">
                {typeof onReschedule === 'function' && canRescheduleAppointment && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      onReschedule(service);
                    }}
                    className="w-full px-3 py-2 text-left text-13 font-medium text-zinc-900 hover:bg-zinc-50 u-focus-ring"
                  >
                    Reschedule appointment
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setShowCancelModal(true);
                  }}
                  className="w-full px-3 py-2 text-left text-13 font-medium text-alert-fg hover:bg-zinc-50 u-focus-ring"
                >
                  Cancel appointment
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="h-9 w-9 inline-flex items-center justify-center rounded-sm bg-white border-hairline border-zinc-300 text-zinc-900 u-focus-ring"
            >
              <X size={17} strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div className="px-6 py-5">
          <h1 className="text-22 font-medium tracking-tight text-zinc-900 mb-4">
            {service.customerName || `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'Customer'}
          </h1>

          {loading && <div className="text-13 text-ink-secondary py-2">Loading customer details...</div>}
          {error && <div className="text-13 text-alert-fg py-2">{error}</div>}<OnSiteContactSection service={service} canMessage={officeActions} onMessage={onMessageOnSite} className="mb-5" />

          <div className="space-y-3 mb-5">
            {phone && (
              <div>
                <div className="u-label text-ink-tertiary mb-1">Phone</div>
                <CallBridgeLink phone={phone} customerIdHint={service.customerId} customerName={service.customerName} className="text-14 text-zinc-900 hover:underline">
                  {phone}
                </CallBridgeLink>
              </div>
            )}
            {email && (
              <div>
                <div className="u-label text-ink-tertiary mb-1">Email</div>
                <a href={`mailto:${email}`} className="text-14 text-zinc-900 hover:underline break-words">{email}</a>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {phone && (
                <a
                  href={sidebarMessagesHref(phone, service.customerId, officeActions)}
                  className="inline-flex h-9 items-center rounded-sm border-hairline border-zinc-300 bg-white px-3 text-12 font-medium uppercase tracking-label text-zinc-900 no-underline u-focus-ring"
                >
                  View messages
                </a>
              )}
              {officeActions && service.customerId && (
                typeof onOpenCustomer360 === 'function' ? (
                  <button
                    type="button"
                    onClick={() => onOpenCustomer360(service.customerId)}
                    className="inline-flex h-9 items-center rounded-sm border-hairline border-zinc-300 bg-white px-3 text-12 font-medium uppercase tracking-label text-zinc-900 u-focus-ring"
                  >
                    Customer 360
                  </button>
                ) : inRouter ? (
                  <Link
                    to={`/admin/customers?customerId=${encodeURIComponent(service.customerId)}`}
                    className="inline-flex h-9 items-center rounded-sm border-hairline border-zinc-300 bg-white px-3 text-12 font-medium uppercase tracking-label text-zinc-900 no-underline u-focus-ring"
                  >
                    Customer 360
                  </Link>
                ) : (
                  <a
                    href={`/admin/customers?customerId=${encodeURIComponent(service.customerId)}`}
                    className="inline-flex h-9 items-center rounded-sm border-hairline border-zinc-300 bg-white px-3 text-12 font-medium uppercase tracking-label text-zinc-900 no-underline u-focus-ring"
                  >
                    Customer 360
                  </a>
                )
              )}
            </div>
          </div>

          <Section title="Appointment">
            <div className="text-14 text-zinc-900">{timeWindow}{duration ? ` (${duration})` : ''}</div>
            <div className="text-13 text-ink-secondary mt-1">{fmtDateLong(service.scheduledDate)}</div>
            {address && (
              <div className="mt-4">
                <div className="u-label text-ink-tertiary mb-1">Location</div>
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-14 text-zinc-900 hover:underline"
                >
                  {address}
                </a>
              </div>
            )}
            {/* The stop's gate and access codes, read only. */}
            <ScheduleAccessSection service={service} variant="panel" />
            {service.technicianName && (
              <div className="mt-4">
                <div className="u-label text-ink-tertiary mb-1">Staff</div>
                <div className="text-14 text-zinc-900">{service.technicianName}</div>
              </div>
            )}
          </Section>

          <Section title="Services and items">
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-hairline border-zinc-100">
              <div className="min-w-0">
                <div className="text-14 text-zinc-900">{baseServiceLabel}</div>
                <div className="text-13 text-ink-secondary mt-1">{[fmtTime(service.windowStart), duration].filter(Boolean).join(' · ')}</div>
              </div>
              <div className="u-nums text-14 text-zinc-900">{money(baseServicePrice)}</div>
            </div>
            {splitAppointmentAddons && appointmentAddons.map((addon) => (
              <div key={addon.id || addon.serviceId || addon.serviceName} className="flex items-start justify-between gap-3 py-3 border-b border-hairline border-zinc-100">
                <div className="min-w-0">
                  <div className="text-14 text-zinc-900">{addon.serviceName || 'Service add-on'}</div>
                  <div className="text-13 text-ink-secondary mt-1">Add-on service</div>
                </div>
                <div className="u-nums text-14 text-zinc-900">{money(Number(addon.estimatedPrice || 0))}</div>
              </div>
            ))}
            <div className="flex items-center justify-between gap-3 pt-3">
              <div className="text-14 font-medium text-zinc-900">Total</div>
              <div className="u-nums text-14 font-medium text-zinc-900">{money(total)}</div>
            </div>
            {siblingNeedsReview && (
              <div className="text-14 text-alert-fg mt-1">
                Combined-trip invoice needs review — resolve on Customer 360 before charging.
              </div>
            )}
            {siblingCoverage && siblingCoverage.collectible && (
              <div className="text-14 text-ink-primary mt-1">
                {siblingCoverage.detail}
                {siblingCoverage.invoiceHref && (
                  <>
                    {' '}
                    <a href={siblingCoverage.invoiceHref} className="text-ink-primary underline">
                      Open invoice
                    </a>
                  </>
                )}
              </div>
            )}
            {siblingCoverage && !siblingCoverage.collectible && (
              <div className="text-14 text-ink-secondary mt-1">{siblingCoverage.detail}</div>
            )}
            {officeActions && (
              <a
                href={`/admin/invoices?customer=${encodeURIComponent(service.customerId)}`}
                className="mt-4 inline-flex h-10 w-full items-center justify-center rounded-sm bg-zinc-900 px-4 text-13 font-medium uppercase tracking-label text-white no-underline u-focus-ring"
              >
                Take payment
              </a>
            )}
          </Section>

          <Section title="Client notes">
            <textarea
              value={note}
              onChange={(e) => { if (!noteRedacted) { setNote(e.target.value); setSavedNote(false); } }}
              readOnly={noteRedacted}
              disabled={noteRedacted}
              placeholder="Add a note"
              rows={4}
              className="w-full rounded-sm border-hairline border-zinc-300 bg-white px-3 py-2 text-14 text-zinc-900 focus:border-zinc-900 focus:outline-none focus:ring-2 focus:ring-zinc-900 disabled:opacity-60"
            />
            {noteRedacted && (
              <div className="mt-1 text-12 text-ink-tertiary">
                Access codes in this note are hidden outside the visit window.
              </div>
            )}
            <div className="mt-2 flex items-center justify-between gap-3">
              <span className="text-12 text-ink-tertiary">
                {savedNote ? 'Saved' : noteDirty ? 'Unsaved changes' : ''}
              </span>
              <button
                type="button"
                onClick={saveNote}
                disabled={!noteDirty || savingNote}
                className="h-8 px-3 rounded-sm border-hairline border-zinc-300 bg-white text-12 font-medium uppercase tracking-label text-zinc-900 disabled:opacity-40 u-focus-ring"
              >
                {savingNote ? 'Saving...' : 'Save note'}
              </button>
            </div>
          </Section>

          <SidebarPaymentOnFileSection show={officeActions} cards={cards} />

          {payments.length > 0 && (
            <Section title="Transactions">
              {payments.slice(0, 5).map((payment) => (
                <div key={payment.id} className="flex items-start justify-between gap-3 py-2 border-b border-hairline border-zinc-100 last:border-b-0">
                  <div>
                    <div className="text-14 text-zinc-900">{payment.status || 'payment'}</div>
                    <div className="text-12 text-ink-secondary">{fmtDateLong(payment.payment_date || payment.created_at)}</div>
                  </div>
                  <div className="u-nums text-14 text-zinc-900">{money(payment.amount)}</div>
                </div>
              ))}
            </Section>
          )}

          <Section title="Appointments history">
            {appointmentHistory.length === 0 ? (
              <div className="text-14 text-ink-secondary">No appointments found</div>
            ) : appointmentHistory.map((item) => (
              <div key={item.id} className="py-3 border-b border-hairline border-zinc-100 last:border-b-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-14 font-medium text-zinc-900">
                      {fmtApptDate(item.scheduled_date, item.window_start)}
                    </div>
                    <div className="text-13 text-ink-secondary mt-1 truncate">{item.service_type || 'Service'}</div>
                    {item.tech_name && <div className="text-12 text-ink-tertiary mt-1">Staff: {item.tech_name}</div>}
                  </div>
                  <span className="text-11 uppercase tracking-label text-ink-tertiary">
                    {item.isCurrent ? 'Current' : item.status || ''}
                  </span>
                </div>
              </div>
            ))}
          </Section>
        </div>
      </aside>

      {showCancelModal && (
        <div className="pointer-events-auto fixed inset-0 z-[1010] flex items-center justify-center bg-black/40 px-0 sm:px-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="cancel-appointment-title"
            className="w-full h-full sm:h-auto max-w-none sm:max-w-[520px] max-h-none sm:max-h-[calc(100vh-48px)] overflow-y-auto rounded-none sm:rounded-sm bg-white shadow-2xl box-border pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
          >
            <div className="border-b border-hairline border-zinc-200 px-6 py-4 flex items-center justify-between gap-3">
              <h2 id="cancel-appointment-title" className="text-18 font-medium text-zinc-900">
                Cancel appointment
              </h2>
              <button
                type="button"
                onClick={() => setShowCancelModal(false)}
                aria-label="Close cancel appointment dialog"
                className="h-9 w-9 inline-flex items-center justify-center rounded-sm bg-white border-hairline border-zinc-300 text-zinc-900 u-focus-ring"
              >
                <X size={17} strokeWidth={1.75} />
              </button>
            </div>

            <div className="px-6 py-5">
              <p className="text-14 font-medium text-zinc-900">
                Are you sure you want to cancel {customerFirstName}'s appointment?
              </p>
              <p className="mt-3 text-14 leading-6 text-ink-secondary">
                This appointment will be removed from your calendar and will appear as canceled in {customerDisplayName}'s appointment history.
              </p>

              <div className="mt-6">
                <div className="text-13 font-medium text-zinc-900 mb-3">Apply changes to</div>
                <div className="space-y-2">
                  {sidebarCancelScopes(officeActions).map(([value, label]) => {
                    const disabled = value !== 'this_only' && !canCancelSeries;
                    return (
                      <label
                        key={value}
                        className={`flex items-center gap-3 rounded-sm border-hairline px-3 py-3 text-14 ${disabled ? 'border-zinc-100 text-ink-tertiary bg-zinc-50' : 'border-zinc-200 text-zinc-900 bg-white'}`}
                      >
                        <input
                          type="radio"
                          name="cancel-scope"
                          value={value}
                          checked={cancelScope === value}
                          disabled={disabled}
                          onChange={() => setCancelScope(value)}
                          className="h-4 w-4 accent-zinc-900"
                        />
                        <span>{label}</span>
                      </label>
                    );
                  })}
                </div>
                {officeActions && !canCancelSeries && (
                  <div className="mt-2 text-12 text-ink-tertiary">Series options are available for recurring appointments.</div>
                )}
                <SkipVisitOption key={service.id} service={service} enabled={officeActions} origin="appointment sidebar" onSkipped={onCancel} />
              </div>

              <div className="mt-6">
                <div className="text-13 font-medium text-zinc-900 mb-3">Client booking notifications</div>
                <div className="text-12 font-medium uppercase tracking-label text-ink-tertiary mb-2">Notification type</div>
                <div className="space-y-2">
                  {[
                    ['text', 'Text message (preferred)'],
                    ['none', "Don't send a notification"],
                  ].map(([value, label]) => (
                    <label key={value} className="flex items-center gap-3 text-14 text-zinc-900">
                      <input
                        type="radio"
                        name="notification-type"
                        value={value}
                        checked={notificationType === value}
                        onChange={() => setNotificationType(value)}
                        className="h-4 w-4 accent-zinc-900"
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="mt-6">
                <label className="block text-13 font-medium text-zinc-900 mb-2" htmlFor="cancel-notification-message">
                  Notification message
                </label>
                <textarea
                  id="cancel-notification-message"
                  value={notificationMessage}
                  onChange={(e) => setNotificationMessage(e.target.value)}
                  rows={4}
                  className="w-full rounded-sm border-hairline border-zinc-300 bg-white px-3 py-2 text-14 text-zinc-900 focus:border-zinc-900 focus:outline-none focus:ring-2 focus:ring-zinc-900"
                />
                <div className="mt-2 text-12 leading-5 text-ink-tertiary">
                  This message is saved with the cancellation note. A cancellation text is sent when a reminder record exists.
                </div>
              </div>
              <CancelFeeNotice serviceId={service.id} scope={cancelScope} />
            </div>

            <div className="border-t border-hairline border-zinc-200 px-6 py-4 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCancelModal(false)}
                className="h-10 px-4 rounded-sm border-hairline border-zinc-300 bg-white text-13 font-medium uppercase tracking-label text-zinc-900 u-focus-ring"
              >
                Return to editing
              </button>
              <button
                type="button"
                onClick={cancelAppointment}
                disabled={cancelling || (cancelScope !== 'this_only' && !canCancelSeries)}
                className="h-10 px-4 rounded-sm bg-red-600 text-13 font-medium uppercase tracking-label text-white disabled:opacity-50 u-focus-ring"
              >
                {cancelling ? 'Cancelling...' : 'Cancel appointment(s)'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
