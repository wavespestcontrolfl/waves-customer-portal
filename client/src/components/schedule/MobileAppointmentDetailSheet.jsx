// admin-ui-standard: v1
// Mobile-only detail sheet shown when a user taps an appointment row in the
// MobileDispatchList.
//   X · Edit header · Review & checkout CTA · Customer (chevron to Customer 360)
//   · Services and items · Date and time · Location (map deep-link) ·
//   Appointment note (editable) · Booked on <date> footer ·
//   Cancel appointment / No treatment needed / Quick Move Appointment /
//   Book next appointment.
//
// Review & checkout  → opens MobileCheckoutSheet (pricing review
//                      → MobilePaymentSheet → Tap to Pay / Cash / etc.).
// Edit (top-right)   → opens EditServiceModal (existing V1).
// Cancel             → PUT /admin/dispatch/:id/status with status="cancelled"
//                      + scope this_only | following | series (recurring only)
//                      (existing endpoint). The manual Mark-as-no-show button
//                      was removed 2026-07-31 (owner call) — misses go through
//                      the Quick Move sheet's soft No-show reason (rebook +
//                      text); the terminal no_show status stays reachable via
//                      the API and the nightly missed-appointment detection.
// Book next          → opens CreateAppointmentModal with this customer
//                      pre-filled (defaultCustomer prop).
// Note save          → PATCH /admin/dispatch/:id/note (new endpoint).

import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useOptionalNavigate from '../../hooks/useOptionalNavigate';
import { TIMEZONE, etDateString } from '../../lib/timezone';
import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import CancelFeeNotice from './CancelFeeNotice';
import SkipVisitOption from './SkipVisitOption';
import NoTreatmentOption from './NoTreatmentOption';
import VisitHoldControls, { OnHoldChip } from './VisitHoldControls';
import ArrivalAlertHeader, { CustomerCallAction } from './ArrivalAlertHeader';
import { ScheduleAppointmentNoteField, useSyncedAppointmentNote } from './ScheduleAppointmentNoteField';
import { OnSiteContactSection } from './OnSiteContactRow';
import MobileCustomerDetailSheet from './MobileCustomerDetailSheet';
import RainOutSheet from './RainOutSheet';
import { formatTimeWindow } from './timeWindow';
import { Badge, buttonStyles, SearchInput } from '../ui';
import { toldBadgeText } from './dayOnlyPromise';
import EstimateProvenanceCard from './EstimateProvenanceCard';
import BillingLaneCard from './BillingLaneCard';
import PrepaidYearBox from './PrepaidYearBox';
import VisitAgreementBanner from './VisitAgreementBanner';
import ConsultationOutcomeSheet from '../ConsultationOutcomeSheet';
import { canRecordConsultationOutcome } from '../../lib/consultationVisit';
import { cancelPermissionsFor } from './visitActions';
import PrepaySwitchSheet from './PrepaySwitchSheet';
import { useCanHandleBilling } from '../../hooks/useStaffRole';
import { useCustomerCards } from '../../hooks/useCustomerCards';
import { attachedVisitInvoice, visitInvoiceStatusNote } from './visitInvoice';
import { describeCardRequestState, describeCardRequestResult, canSendCardRequest } from './cardLinkStatus';
import { siblingCoverageCopy } from '../../lib/siblingInvoiceCoverage';
import { stopDirectionsHref } from '../../lib/directionsHref';
import GateNavigationPanel from '../tech/GateNavigationPanel';
import { customerMessageHref } from './customerMessageHref';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { ScheduleAccessSection } from './ScheduleAccess';
import EmailBouncedNote from './EmailBouncedNote';
import { useUiDensity } from '../ui';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
// How long Confirm cancellation stays off after the stop menu opens the cancel panel.
const CANCEL_ARM_MS = 400;

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      // Keep the server's message: the cancel refusals (prepaid series,
      // terminal state) carry the operator's only recovery path.
      const json = await r.json().catch(() => ({}));
      const err = new Error(json?.error || `HTTP ${r.status}`);
      // The consultation sheet reads a 404 as "nothing recorded yet".
      err.status = r.status;
      throw err;
    }
    return r.json();
  });
}

function tierLabel(t) {
  if (!t) return '';
  const s = String(t).toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatDateLong(dateStr) {
  if (!dateStr) return '';
  const iso = String(dateStr).split('T')[0];
  const d = new Date(iso + 'T12:00:00Z');
  return d.toLocaleDateString('en-US', {
    timeZone: TIMEZONE,
    weekday: 'long', month: 'short', day: 'numeric', year: 'numeric',
  });
}

function formatBookedOn(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

// The day list's style: "8:00–8:30 AM" (timeWindow.js).
function formatWindow(svc) {
  return formatTimeWindow(svc.windowStart, svc.windowEnd) || svc.windowDisplay || '';
}

function durationHrs(svc) {
  if (!svc.windowStart || !svc.windowEnd) return '';
  const toMin = (hm) => {
    const m = hm.match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  };
  const a = toMin(svc.windowStart);
  const b = toMin(svc.windowEnd);
  if (a == null || b == null || b <= a) return '';
  const mins = b - a;
  if (mins === 60) return '1 hr';
  if (mins % 60 === 0) return `${mins / 60} hr`;
  if (mins < 60) return `${mins} mins`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h} hr ${m} min`;
}

// A technician reads what completion does, not what the visit costs. A balance still due stays.
function withoutPrediction(lane) {
  return lane?.prediction ? { ...lane, prediction: { ...lane.prediction, amount: null, breakdown: null } } : lane;
}

// What a prepaid visit shows under its price. The amounts are for the office login only.
function PrepaidNote({ seriesCtx, service, amount, adminActions }) {
  if (seriesCtx?.totalCoveredVisits > 1) {
    return (
      <div className="mt-3 rounded-sm border border-hairline border-zinc-200 bg-zinc-50" style={{ padding: '10px 14px' }}>
        <div className="flex items-center justify-between gap-3">
          <div className="text-zinc-900 font-bold" style={{ fontSize: 14 }}>
            Paid in full — visit {seriesCtx.visitNumber || '?'} of {seriesCtx.totalVisitsInSeries}
          </div>
          <span
            className="inline-flex items-center rounded-xs font-bold"
            style={{ minHeight: 24, padding: '2px 10px', background: 'var(--waves-tint-success-bg, var(--status-green-bg, #ecfdf5))', color: 'var(--waves-tint-success-ink, var(--status-green, #065f46))', fontSize: 14 }}
          >
            Paid
          </span>
        </div>
        <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 4 }}>
          {seriesCtx.futureCoveredVisits > 0
            ? `${seriesCtx.futureCoveredVisits} more visit${seriesCtx.futureCoveredVisits === 1 ? '' : 's'} covered`
            : 'Final visit on this plan'}
          {adminActions && ` · $${seriesCtx.perVisitAmount.toFixed(2)}/visit`}
          {seriesCtx.method ? ` · ${seriesCtx.method.replace(/_/g, ' ')}` : ''}
        </div>
      </div>
    );
  }
  return (
    <div className="text-ink-secondary text-center mt-2" style={{ fontSize: 14 }}>
      Prepaid{adminActions && ` $${amount.toFixed(2)}`}
      {service.prepaidMethod ? ` via ${service.prepaidMethod.replace(/_/g, ' ')}` : ''} — no charge needed
    </div>
  );
}

// The visit's total. A technician with nothing to collect gets no amount, only how it is paid.
function VisitTotalRow({ total, prepaidCovered, siblingCoverage, siblingNeedsReview }) {
  if (!total && !prepaidCovered && !siblingCoverage && !siblingNeedsReview) return null;
  return (
    <div className="py-3 flex items-center justify-between">
      <span className="text-zinc-900 font-bold" style={{ fontSize: 16 }}>
        {total ? 'Total' : 'Payment'}
      </span>
      <span className="text-right">
        {total && <span className="u-nums text-zinc-900 font-bold block" style={{ fontSize: 16 }}>
          {total}
        </span>}
        {prepaidCovered && (
          <span className="text-ink-secondary block" style={{ fontSize: 14 }}>
            Covered by prepay
          </span>
        )}
        {!prepaidCovered && siblingCoverage && (
          <span
            className={siblingCoverage.collectible ? 'block' : 'text-ink-secondary block'}
            style={{ fontSize: 14, color: siblingCoverage.collectible ? 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))' : undefined }}
          >
            {siblingCoverage.short}
          </span>
        )}
        {!prepaidCovered && siblingNeedsReview && (
          <span className="block" style={{ fontSize: 14, color: 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))' }}>
            Needs review on Customer 360
          </span>
        )}
      </span>
    </div>
  );
}

function formatDetailMoney(amount, { adminActions, rawPrice, service, visitInvoice }) {
  const unavailable = !adminActions && rawPrice == null && !service.isCallback
    && service.billingLane?.prediction?.amount == null && !visitInvoice;
  return unavailable ? '—' : `$${amount.toFixed(2)}`;
}

function CustomerMessageAction({ service, onMessage, adminActions, savingNote, onTrigger }) {
  if (!onMessage || !customerMessageHref(service, { requireCustomerId: !adminActions })) return null;
  return (
    <button
      type="button"
      onClick={onTrigger}
      disabled={savingNote}
      className={buttonStyles({ density: 'comfortable', className: 'w-full mt-3' })}
      style={{ minHeight: 44, padding: '14px 12px', fontSize: 15 }}
    >
      Message
    </button>
  );
}

function VisitSheetHeader({ adminActions, onEdit, onClose, savingNote, openAfterSave }) {
  return (
    <div
      className="sticky top-0 z-[1] bg-[var(--surface-primary,white)] flex items-center justify-between gap-2 px-3 border-b border-hairline border-[var(--border-default,#d7e4ef)]"
      style={{ height: 'calc(64px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
    >
      <button
        type="button"
        onClick={onClose}
        disabled={savingNote}
        aria-label="Close"
        className={buttonStyles({ density: 'comfortable', variant: 'ghost' })}
        style={{ height: 44, padding: '0 18px', fontSize: 14 }}
      >
        Close
      </button>
      {adminActions && (
        <button
          type="button"
          onClick={() => openAfterSave(onEdit)}
          disabled={savingNote}
          aria-label="Edit appointment"
          className={buttonStyles({ density: 'comfortable' })}
          style={{ height: 44, padding: '0 16px', fontSize: 14 }}
        >
          Edit
        </button>
      )}
    </div>
  );
}

function isVisitPrepaidCovered(service, isPrepaid, prepaidAmt, total) {
  return service.prepaidCovered === true || (isPrepaid && prepaidAmt >= total);
}

function useActiveFlowPin({ nestedOverlayOpen, holdFlowActive, actionBusy, savingNote, noteDirty, service, onActiveFlowChange }) {
  const active = Boolean(nestedOverlayOpen || holdFlowActive || actionBusy || savingNote || noteDirty);
  useLayoutEffect(() => {
    onActiveFlowChange?.(active, service);
  }, [active, service, onActiveFlowChange]);
  useLayoutEffect(() => () => { onActiveFlowChange?.(false, service); }, [onActiveFlowChange]);
}

function attachEditableNote(service, note, notesEditable) {
  return notesEditable && !service?.notesRedacted ? { ...service, notes: note } : service;
}

function AppointmentNoteSection({ service, notesEditable, note, noteDirty, noteSavedAt, savingNote, onChange, onSaveAndClose }) {
  return (
    <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
      <div className="text-zinc-900 font-bold" style={{ fontSize: 20, marginBottom: 10 }}>
        Appointment note
      </div>
      {notesEditable ? (
        <>
          <ScheduleAppointmentNoteField
            aria-label="Appointment note"
            value={note}
            service={service}
            onChange={onChange}
            rows={4}
            className="w-full bg-[var(--surface-primary,white)] border-hairline border-[var(--border-strong,#bfd2e2)] rounded-[10px] px-3 py-3 text-ink-primary u-focus-ring disabled:opacity-60"
            style={{ fontSize: 16, resize: 'vertical', minHeight: 96, fontFamily: 'inherit' }}
            hintStyle={{ fontSize: 14 }}
          />
          <div className="flex items-center justify-between mt-2">
            <span className="text-ink-tertiary" style={{ fontSize: 14 }}>
              {noteSavedAt ? 'Saved' : noteDirty ? 'Unsaved changes' : ''}
            </span>
            <button
              type="button"
              onClick={onSaveAndClose}
              disabled={savingNote}
              className={buttonStyles({ density: 'comfortable' })}
              style={{ minHeight: 44, padding: '8px 18px', fontSize: 14 }}
            >
              {savingNote ? 'Saving' : noteDirty ? 'Save' : 'Done'}
            </button>
          </div>
        </>
      ) : (
        <p data-testid="note-unloaded-guard" className="text-ink-secondary" style={{ fontSize: 14 }}>
          Appointment notes are not loaded in quick view. Open Edit to view or update notes safely.
        </p>
      )}
    </section>
  );
}

function DetailRainOutOverlay({ show, service, arrivalAlert, adminActions, committedRef, onDismissRainOut, onCloseSheet, onRescheduled }) {
  if (!show || !service?.id) return null;
  return (
    <RainOutSheet
      service={service}
      initialReason={arrivalAlert ? 'running_late' : undefined}
      allowRouteScope={adminActions}
      onClose={() => {
        onDismissRainOut();
        if (committedRef.current) onCloseSheet?.();
      }}
      onDone={(result) => {
        if (result?.movedCount > 0) committedRef.current = true;
        const keepOpen = Boolean(result?.failedCount || result?.notTexted || result?.overlapCount);
        onRescheduled?.(service, { keepOpen });
        if (!keepOpen) {
          onDismissRainOut();
          onCloseSheet?.();
        }
      }}
    />
  );
}

export default function MobileAppointmentDetailSheet({
  service,
  onClose,
  onEdit, onMessage, onMessageOnSite, onTreatmentPlan,
  onReviewCheckout,
  onCompleteService,
  onBookNext,
  onCancelled,
  onRescheduled,
  // Fired when an action inside the sheet changed this visit's money state
  // (the annual-prepay switch, a "No treatment needed" closeout) so the caller can refetch the row —
  // its billing lane and attached invoice both moved.
  onBillingChanged,
  // False for a login the server refuses office actions (a technician role):
  // hides series cancellation, Quick Move's whole-route scope, the
  // card-request send, Edit and Book next, which /admin/dispatch/:id/status,
  // /rain-out, POST /card-request, PUT /update-details and POST
  // /admin/schedule answer with 403 for a non-admin.
  adminActions = true,
  // GATE_NEW_CALLER_BOOKING (the day view's newCallerBooking): a visit booked by
  // address offers Link customer; onCustomerLinked refetches the day.
  newCallerBooking = false,
  onCustomerLinked,
  // After Wrong code or Add gate code, refetch the
  // day and resolve to this visit's fresh row (or null) for the Access section.
  onAccessChanged,
  // GATE_VISIT_HOLD (the day feed's visitHold): "Customer will call - put on hold" and, for the office, Release hold.
  // onHoldChanged refetches the route after either one.
  visitHold = false,
  onHoldChanged,
  // The phone stop menu's Cancel row (owner 2026-12-03): open on this visit's cancel panel; a person still confirms.
  openCancelPanel,
  // Actionable arrival-alert header + Waves press-1 call bridge + stored-group hold guard (owner 2026-12-19).
  arrivalAlert = null,
  callAction = null,
  isStoredVisitGroup = false,
  notesEditable = true,
  onActiveFlowChange = null,
}) {
  const { note, setNote, noteSavedAt, setNoteSavedAt, noteDirty: syncedNoteDirty } = useSyncedAppointmentNote(service);
  const navigate = useOptionalNavigate();
  const [showOutcome, setShowOutcome] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [actionBusy, setActionBusy] = useState('');
  // Cancel confirm panel — replaces the old window.confirm so the operator
  // always chooses whether the customer gets the cancellation text.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelNotificationType, setCancelNotificationType] = useState('text');
  // Series scope, same three options the desktop sidebar and Edit-appointment
  // modal already send. Non-recurring visits never show the picker and stay
  // on 'this_only'.
  const [cancelScope, setCancelScope] = useState('this_only');
  const cancelPanelRef = useRef(null);
  const [showCustomer, setShowCustomer] = useState(false);
  const [showRainOut, setShowRainOut] = useState(false);
  const [holdFlowActive, setHoldFlowActive] = useState(false);
  // A Quick Move that committed but stayed open on a warning: this sheet's row is
  // now stale, so dismissing that warning closes Details too (no second move or
  // text from the old row).
  const rainOutCommitted = useRef(false);
  const [estimateSource, setEstimateSource] = useState(null);
  // Saved payment methods, shown inside the estimate provenance card so the
  // tech knows a card is on file before choosing how to collect.
  const { cards: cardsOnFile } = useCustomerCards(service?.customerId || service?.customer_id);
  // Card-on-file / Auto Pay secure-link state + office send action (same
  // rollup the desktop editor's Cards on file panel shows).
  const [cardRequestInfo, setCardRequestInfo] = useState(null);
  const [cardLinkSending, setCardLinkSending] = useState(false);
  const [cardLinkNotice, setCardLinkNotice] = useState(null);
  // On-site annual-prepay switch (GATE_ONSITE_PREPAY_SWITCH). Same rule as
  // the prepay-on-book Billing control: render the action only when the lane
  // is live, never an offered choice that silently no-ops. Fails closed — an
  // unreachable probe leaves the action hidden.
  const [prepaySwitchEnabled, setPrepaySwitchEnabled] = useState(false);
  const [showPrepaySwitch, setShowPrepaySwitch] = useState(false);
  // Money moved inside the switch sheet: reported to the caller only when
  // the sheet CLOSES (Codex P1 r18) — firing mid-flow would let the caller
  // unmount this sheet under the operator's Done screen, and NOT firing
  // would leave this detail sheet showing the voided invoice snapshot.
  const prepaySwitchDirty = useRef(false);

  // Nested overlays own their Escape key. Otherwise the shared modal hook
  // reaches the same save-aware close path as both visible close controls.
  const serviceId = service?.id;
  const { ask, dialog, inform } = useAdminDialogs(serviceId);
  const nestedOverlayOpen = [dialog, showCustomer, showRainOut, showOutcome, showPrepaySwitch].some(Boolean);
  const dialogRef = useModalFocus(true, nestedOverlayOpen ? null : () => { void saveAndClose(); }, !nestedOverlayOpen);
  const density = useUiDensity();
  useLockBodyScroll(true);

  useEffect(() => {
    setCardRequestInfo(null);
    setCardLinkNotice(null);
    if (!serviceId) return undefined;
    let cancelled = false;
    adminFetch(`/admin/schedule/${service.id}/card-request`)
      .then(data => { if (!cancelled) setCardRequestInfo(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [serviceId]);

  const sendCardRequestLink = async () => {
    if (!(await ask(`Text ${service.customerName || 'this customer'} a secure card / Auto Pay setup link?`, { confirmLabel: 'Send link' }))) return;
    setCardLinkSending(true);
    try {
      const result = await adminFetch(`/admin/schedule/${service.id}/card-request`, { method: 'POST' });
      setCardLinkNotice(describeCardRequestResult(result));
      try {
        const fresh = await adminFetch(`/admin/schedule/${service.id}/card-request`);
        setCardRequestInfo(fresh);
      } catch { /* keep the outcome notice */ }
    } catch (e) {
      setCardLinkNotice({ tone: 'bad', text: `Send failed: ${e.message}` });
    } finally {
      setCardLinkSending(false);
    }
  };

  const billingActions = useCanHandleBilling();
  useEffect(() => {
    if (!billingActions) {
      setPrepaySwitchEnabled(false);
      return undefined;
    }
    let cancelled = false;
    adminFetch('/admin/schedule/annual-prepay-availability')
      .then((d) => { if (!cancelled) setPrepaySwitchEnabled(!!d?.switchEnabled); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [billingActions]);

  useEffect(() => {
    setShowPrepaySwitch(false);
    setConfirmingCancel(false);
    setCancelScope('this_only');
    setCancelNotificationType('text');
    setShowCustomer(false);
    setShowRainOut(false);
    setShowOutcome(false);
    setActionBusy('');
    rainOutCommitted.current = false;
  }, [serviceId]);

  const { canCancelSeries, canCancelVisit } = cancelPermissionsFor(service, adminActions);
  // Runs after the reset above, so the stop menu's panel survives it. The panel's controls stay off for a moment,
  // so a second tap on the menu row cannot land on Confirm cancellation (its default is to text the customer).
  useEffect(() => {
    if (!openCancelPanel || !canCancelVisit) return undefined;
    const settle = () => setActionBusy((busy) => (busy === 'arming' ? '' : busy));
    setConfirmingCancel(true);
    setActionBusy('arming');
    const armTimer = setTimeout(settle, CANCEL_ARM_MS);
    return () => {
      clearTimeout(armTimer);
      settle();
    };
  }, [openCancelPanel, canCancelVisit]);
  useEffect(() => {
    if (openCancelPanel && confirmingCancel) cancelPanelRef.current?.scrollIntoView?.({ block: 'center' });
  }, [openCancelPanel, confirmingCancel]);

  useEffect(() => {
    setNote(service?.notes || '');
    setNoteSavedAt(null);
  }, [serviceId, service?.notes]);

  useEffect(() => {
    setEstimateSource(null);
    if (!service?.sourceEstimateId) return;
    let cancelled = false;
    adminFetch(`/admin/schedule/${service.id}/estimate-source`)
      .then(data => { if (!cancelled && data?.linked) setEstimateSource(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [serviceId, service?.sourceEstimateId]);

  if (!service) return null;

  const tier = service.waveguardTier ? String(service.waveguardTier).toLowerCase() : null;
  const rawPrice = service.estimatedPrice != null ? Number(service.estimatedPrice) : null;
  // Positive-price precedence — matches completionInvoiceAmount /
  // predictCompletionBilling (server/services/billing-lane.js), which both
  // treat `estimatedPrice != null && Number(estimatedPrice) > 0` as "this
  // visit has its own authoritative price," never a bare != null. A
  // stamped 0 means the SAME server resolver already fell through to the
  // per-application fee / rate for this row's own prediction, so a $0
  // rawPrice must defer to the prediction exactly like a null one does
  // (mirrors the MobileCheckoutSheet / CompletionPanel fix — codex
  // pre-push P1).
  const hasOwnPrice = rawPrice != null && rawPrice > 0;
  // Sibling-covered first-application visit (a combined per-application
  // accept): this visit is deliberately unpriced because a same-day
  // sibling's invoice already covers it — never preview a $0 or a borrowed
  // rate for it. `billingLane.siblingCoverage` is the ONE canonical
  // per-visit collection verdict the server computes (owner decision —
  // narrow + fail closed) — this sheet renders THAT and nothing else for
  // collect/settled/review copy; `siblingCoveredInvoice` below is kept only
  // for the sibling's service-type label / breakdown, which still ride on
  // the naive prediction.
  const siblingCoveredInvoice = service.billingLane?.prediction?.kind === 'covered_sibling_invoice'
    ? service.billingLane.prediction
    : null;
  // Scoped to siblingCoveredInvoice (never for a 'review' verdict, rendered
  // by its own block below) so the two never render at once.
  const siblingCoverage = siblingCoveredInvoice
    ? siblingCoverageCopy(service.billingLane?.siblingCoverage, {
      siblingServiceType: siblingCoveredInvoice.siblingServiceType || null,
    })
    : null;
  // A definitive 'review' verdict: the mint resolver refuses to charge this
  // visit either way, so it must never preview a $ amount or offer Charge;
  // the billing-lane card tells staff to resolve it on Customer 360.
  const siblingNeedsReview = service.billingLane?.siblingCoverage?.state === 'review';
  // Callbacks (re-services) are free for recurring/WaveGuard customers — don't
  // preview the monthlyRate fallback (mirrors the completion panel + checkout).
  // For an unpriced visit, monthlyRate is only ever the right fallback for a
  // monthly-membership customer — everywhere else (per_application's own
  // acceptance fee, a plain per_visit/one_time lane, sibling-covered
  // first-application visits…) the AUTHORITATIVE amount is the schedule
  // payload's own billingLane.prediction, computed server-side by the exact
  // same predictCompletionBilling / completionInvoiceAmount (billing-lane.js)
  // completion itself uses — never re-derived locally, so this can't drift
  // from what completion actually bills (mirrors the CompletionPanel fix;
  // codex pre-push P1, twice: a local tier/lane guard either showed the
  // wrong monthlyRate for a legacy inferred lane, or zeroed a real
  // per-application fee). This also fixes the original defect: an EXPLICIT
  // per_application/per_visit customer previewed the annual/12 equivalent
  // (e.g. $74.70) as an unpriced visit's price, a number with no
  // relationship to what that visit bills.
  //
  // The prediction's `amount` is ALREADY net of prepaidAmount for an
  // 'invoice'/'auto_charge' kind (predictCompletionBilling subtracts it
  // server-side), and a 'prepaid' kind's amount is what was ALREADY
  // collected, not a new balance — so `usingUnpricedPrediction` below keeps
  // the prepaidCovered comparison from netting the SAME prepayment a second
  // time against a figure that's already final (codex pre-push P1:
  // double-netting misclassified a partially-prepaid visit as fully
  // covered, hiding a real remaining balance).
  const predictionKind = service.billingLane?.prediction?.kind || null;
  const usingUnpricedPrediction = !hasOwnPrice && !service.isCallback;
  const price = hasOwnPrice
    ? rawPrice
    : (service.isCallback || predictionKind === 'prepaid'
      ? 0
      : Number(service.billingLane?.prediction?.amount) || 0);
  const appointmentAddons = Array.isArray(service.serviceAddons) ? service.serviceAddons : [];
  const appointmentAddonTotal = Math.round(
    appointmentAddons.reduce((sum, addon) => sum + (Number(addon.estimatedPrice) || 0), 0) * 100
  ) / 100;
  const splitAppointmentAddons = appointmentAddons.length > 0 && appointmentAddonTotal > 0 && appointmentAddonTotal < price;
  const baseServicePrice = splitAppointmentAddons
    ? Math.max(0, Math.round((price - appointmentAddonTotal) * 100) / 100)
    : price;
  const baseServiceLabel = splitAppointmentAddons
    ? (service.serviceType || 'Service')
    : (service.serviceTypeDisplay || service.serviceType || 'Service');
  const total = Math.max(0, price);
  const timeWindow = formatWindow(service);
  const hrs = durationHrs(service);

  // Membership coverage is the server's call, not this sheet's (codex
  // round-2 P1): tier + a null/zero price used to stand in for "covered",
  // but a tiered per_application customer can carry a real, positive
  // invoice/auto_charge prediction for THIS unpriced row (e.g. the $97.20
  // acceptance-fee case in SchedulePage.billing-lane-amount.test.jsx) —
  // that heuristic zeroed the displayed total, hid "Review & checkout,"
  // and claimed WaveGuard coverage for a visit completion and the mint
  // endpoint both bill. `billingLane.prediction.kind` is the ONLY signal
  // this sheet may treat as membership coverage; a tier badge with no
  // `covered_membership` prediction is decoration, never a $0 inference.
  const coveredByMembership = predictionKind === 'covered_membership';
  const rawPrepaid = service.prepaidAmount ?? service.checkoutPrepaidCredit;
  const prepaidAmt = rawPrepaid != null ? Number(rawPrepaid) : null;
  const isPrepaid = prepaidAmt != null && prepaidAmt > 0;
  const prepaidCovered = usingUnpricedPrediction
    ? predictionKind === 'prepaid'
    : isVisitPrepaidCovered(service, isPrepaid, prepaidAmt, total);
  // prepaidSeriesContext is computed server-side when this visit is part of a
  // family-level prepayment (e.g. $360 covering 4 quarterly visits). Falsy on
  // a one-off prepaid visit, in which case we fall back to the original
  // single-visit "Prepaid $X via Y" copy below.
  const seriesCtx = service.prepaidSeriesContext || null;
  // Codex round 4 P2: a payer-billed prediction (kind 'payer', or the
  // service's own billedToPayer stamp) routes AR to the third-party payer's
  // AP inbox, never in-person collection — the server's payer guard refuses
  // any invoice POST for it. Reading `total` alone missed this for an
  // UNPRICED payer visit whose new server prediction supplies the
  // acceptance fee: `price` above falls through to
  // billingLane.prediction.amount for ANY non-callback/non-prepaid kind,
  // 'payer' included, making `total` positive with nothing this sheet may
  // offer to collect.
  //
  // codex pre-push P2 (round 15, Codex r12 finding): this used to be scoped
  // to `!hasOwnPrice` — but the server's payer guard
  // (admin-schedule.js POST /:id/invoice, PayerService.resolveForInvoice)
  // refuses the mint for EVERY payer-resolved visit unconditionally, with
  // no price check at all. A PRICED payer-billed visit previewed "Review &
  // checkout" here (hasChargeableAmount true) and then 400'd on the tap.
  // Suppress checkout whenever either payer signal is present, priced or
  // not, matching the server exactly.
  const isPayerBilled = predictionKind === 'payer' || !!service.billedToPayer;
  const hasChargeableAmount = total > 0 && !coveredByMembership && !prepaidCovered
    && !siblingCoveredInvoice && !isPayerBilled && !siblingNeedsReview;
  // Fully prepay-covered visits collect nothing, so the line items and total
  // read $0.00 — the monthlyRate fallback figure looks like a bill due when
  // the customer already paid the year up front. Partially prepaid visits
  // (prepaidAmt < total) keep the real figures and the checkout path.
  const displayBasePrice = (prepaidCovered || siblingCoveredInvoice || siblingNeedsReview) ? 0 : baseServicePrice;
  const displayTotal = (prepaidCovered || siblingCoveredInvoice || siblingNeedsReview) ? 0 : total;
  // Invoice already attached to this visit (accept-minted first-visit
  // setup+application invoice, or a tech pre-mint). It's what completion /
  // Charge-now actually collects, so surface its breakdown — the per-visit
  // Total above can legitimately differ (e.g. $115 per application while the
  // first-visit invoice is $214 with the WaveGuard setup fee). Payer-billed
  // visits/invoices are suppressed: that AR routes to the payer's AP inbox
  // and "collected at the visit" wording would send the tech after the
  // homeowner. Server-resolved signals only — raw payerId deliberately NOT
  // consulted (an inactive per-job payer resolves self-pay).
  const attachedInvoice = attachedVisitInvoice(service);
  const visitInvoice = (service.billedToPayer || attachedInvoice?.payerBilled)
    ? null
    : attachedInvoice;
  // Codex r13 P2: the server evaluates the canonical sibling-coverage
  // verdict BEFORE reusing a visit's own attached invoice and refuses (409)
  // every non-'none' verdict — an unpriced sibling-eligible visit with a
  // legacy open invoice on its own row is still collected on the combined
  // trip invoice (or held for review), never through this sheet. Without
  // this, the own-invoice fallback below ORed "Review & checkout" back in
  // after every sibling guard on hasChargeableAmount had removed it.
  const siblingCoverageState = service.billingLane?.siblingCoverage?.state || 'none';
  const siblingCoverageOverridesOwnInvoice = siblingCoverageState !== 'none';
  const hasOpenVisitInvoice = !siblingCoverageOverridesOwnInvoice && !!(
    visitInvoice?.open && Number(visitInvoice.amountDue || 0) > 0
  );
  const visitDate = String(service.scheduledDate || '').slice(0, 10);
  const techNonTodayCheckoutBlocked = !adminActions && !!visitDate && visitDate !== etDateString();
  const hasCheckoutAmount = !techNonTodayCheckoutBlocked && (hasChargeableAmount || hasOpenVisitInvoice);
  // A technician sees no visit or add-on price (owner 2026-11-04), only the total they are there to collect today.
  const showTotal = adminActions || hasCheckoutAmount;
  // Coarse client-side pre-filter for the annual-prepay switch action: a
  // recurring visit, a customer, and a lane where a prepaid year is a
  // meaningful sale. Monthly members' visits are covered by dues (nothing per
  // visit to prepay) and annual_prepay customers already bought one. Every
  // finer rule — cadence support, add-ons, an overlapping term, what the year
  // replaces, the price itself — is the preview endpoint's, so a visit that
  // passes this filter and fails there gets the server's blockReason instead
  // of a hidden button nobody can explain.
  const prepayIneligibleLane = ['monthly_membership', 'annual_prepay'].includes(service.billingLane?.mode);
  const prepaySwitchOffered = prepaySwitchEnabled
    && !!service.customerId
    && !!service.isRecurring
    && !prepayIneligibleLane
    && !prepaidCovered
    && !service.billedToPayer;
  const completionProfile = service.completionProfile || {};
  const linkedProject = service.linkedProject || null;
  // projectBacked covers both special projects and still-project_required
  // one-time types (server 409s those out of /complete); typed
  // service_report profiles serialize projectBacked:false and use the
  // standard completion sheet.
  // An explicit projectBacked value is authoritative. Cut-over service-report
  // visits can retain a legacy linked project, but the completion endpoint
  // follows the profile and accepts those through the standard sheet.
  const projectBackedCompletion = typeof completionProfile.projectBacked === 'boolean'
    ? !!(completionProfile.projectBacked || completionProfile.requiresProject)
    : !!(completionProfile.projectBacked || completionProfile.requiresProject || linkedProject?.id);
  const projectCompletionClosed = projectBackedCompletion
    && (linkedProject?.status === 'closed' || service.status === 'completed');
  const projectCompletionLabel = projectCompletionClosed
    ? 'Project completed'
    : linkedProject?.id
    ? 'Continue project'
    : 'Complete project';

  const noteDirty = notesEditable && syncedNoteDirty;
  useActiveFlowPin({ nestedOverlayOpen, holdFlowActive, actionBusy, savingNote, noteDirty, service, onActiveFlowChange });
  const isLawn = /lawn|turf/.test(String(service?.serviceType || '').toLowerCase());
  const canCompleteService = ['en_route', 'on_site', 'pending', 'confirmed', 'rescheduled'].includes(
    String(service?.status || '').toLowerCase(),
  );
  // Quick Move is a same-day "the route is being hit right now" action
  // (weather or running late) — the server 409s any job dated to a future
  // day, so only surface it on a movable stop scheduled for today (ET).
  const etTodayStr = new Date().toLocaleDateString('en-CA', { timeZone: TIMEZONE });
  const jobDateStr = String(service?.scheduledDate || '').split('T')[0];
  const canRainOut = jobDateStr === etTodayStr && canCompleteService;

  const saveNote = async () => {
    if (!noteDirty) return true;
    setSavingNote(true);
    try {
      await adminFetch(`/admin/dispatch/${service.id}/note`, {
        method: 'PATCH',
        body: JSON.stringify({ notes: note }),
      });
      setNoteSavedAt(Date.now());
      // Reflect saved state locally so noteDirty flips back to false.
      service.notes = note;
      return true;
    } catch (err) {
      await inform('Failed to save note: ' + err.message);
      return false;
    } finally {
      setSavingNote(false);
    }
  };

  // Both close affordances (top ✕ and the note-section button) run through
  // here so a dirty note is saved, never silently discarded. saveNote alerts
  // on failure and returns false — keep the sheet open so the text survives.
  const saveAndClose = async () => {
    if (savingNote) return;
    if (noteDirty) {
      const saved = await saveNote();
      if (!saved) return;
    }
    onClose?.();
  };

  const cancelAppointment = async () => {
    // Busy BEFORE the async card-hold preview — a slow preview must not
    // leave the Cancel control active for a double-tap re-entry.
    setActionBusy('cancel');
    // Card-hold visits inside the late-cancel window: ask whether this is a
    // business-initiated cancel (waive the fee) before committing.
    const scope = canCancelSeries ? cancelScope : 'this_only';
    const { proceed, waiveCardHoldFee } = await confirmCardHoldFeeChoice(service.id, { scope });
    if (!proceed) { setActionBusy(''); return; }
    try {
      const result = await adminFetch(`/admin/dispatch/${service.id}/status`, {
        method: 'PUT',
        body: JSON.stringify({
          status: 'cancelled',
          scope,
          notifyCustomer: cancelNotificationType === 'text',
          waiveCardHoldFee,
        }),
      });
      if (cancelNotificationType === 'text' && result?.notificationSent === false) {
        await inform(`Appointment cancelled, but the text failed: ${result.notificationError || 'customer was not notified'}`);
      }
      setConfirmingCancel(false);
      onCancelled?.(service);
      onClose?.();
    } catch (err) {
      await inform('Failed to cancel: ' + err.message);
    } finally { setActionBusy(''); }
  };

  // After the office skipped this visit from the cancel panel (SkipVisitOption):
  // the sheet closes as it does after a cancel.
  const afterSkip = () => {
    setConfirmingCancel(false);
    onCancelled?.(service);
    onClose?.();
  };

  // Preserve dirty appointment notes before leaving this sheet for Complete,
  // Checkout, Edit, Treatment plan, Book next, or Quick Move (Schedule & Dispatch audit P1-19).
  // When the note is unchanged, invoke synchronously so clicks never introduce
  // an extra microtask before opening a nested dialog or callback.
  const withSavedNote = (fn) => {
    if (savingNote) return;
    if (!noteDirty) {
      fn();
      return;
    }
    saveNote().then((saved) => {
      if (saved) fn();
    });
  };

  // Only attach notes when the server actually loaded them; otherwise preserve the caller's object
  // so reopening Details from Fast Complete never unlocks a blank editor that overwrites stored notes.
  const serviceWithNote = () => attachEditableNote(service, note, notesEditable);

  const completeService = () => {
    withSavedNote(() => onCompleteService?.(serviceWithNote()));
  };

  const handleReviewAction = () => {
    if (!hasCheckoutAmount && projectBackedCompletion && canCompleteService) {
      withSavedNote(() => onCompleteService?.(serviceWithNote()));
      return;
    }
    if (hasCheckoutAmount || canCompleteService) {
      withSavedNote(() => onReviewCheckout?.(serviceWithNote()));
    }
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="ui-dialog visit-sheet fixed inset-0 z-[100] bg-[var(--surface-page,#f3f7fa)] overflow-y-auto [&_button]:appearance-none"
      role="dialog"
      aria-modal="true"
      aria-label="Appointment details"
      data-ui-density={density}
      onClick={(event) => event.stopPropagation()}
      // Portaled to <body>, so the .admin-shell-v2 forced-Roboto rule can't
      // reach this sheet — restate the family (weight comes from the type
      // system: 400 body / 500 font-medium).
      style={{ fontFamily: 'Roboto, system-ui, sans-serif' }}
    >
      {dialog}
      <VisitSheetHeader
        adminActions={adminActions} onEdit={onEdit} onClose={saveAndClose} savingNote={savingNote}
        openAfterSave={(action) => withSavedNote(() => action?.(serviceWithNote()))}
      />

      <div className="px-4 pt-4 mx-auto max-w-[560px] pb-[calc(140px+env(safe-area-inset-bottom,0px))]">
        <ArrivalAlertHeader arrivalAlert={arrivalAlert} wrapAction={withSavedNote} savingNote={savingNote} />
        <div className={canCompleteService ? 'grid grid-cols-2 gap-2' : ''}>
        {canCompleteService && (
          <button
            type="button"
            onClick={completeService}
            disabled={savingNote || projectCompletionClosed}
            className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
            style={{ padding: '14px 12px', fontSize: 15, opacity: savingNote || projectCompletionClosed ? 0.6 : 1 }}
          >
            {savingNote ? 'Saving note' : projectBackedCompletion ? projectCompletionLabel : 'Complete service'}
          </button>
        )}

        {/* Review & checkout */}
        <button
          type="button"
          onClick={handleReviewAction}
          disabled={!hasCheckoutAmount && !canCompleteService}
          className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
          style={{ padding: '14px 12px', fontSize: 15, opacity: (!hasCheckoutAmount && !canCompleteService) ? 0.55 : 1 }}
        >
          {hasCheckoutAmount ? 'Review & checkout' : canCompleteService ? (projectBackedCompletion ? (linkedProject?.id ? 'Open project details' : 'Review project details') : 'Review visit details') : 'Visit complete'}
        </button>
        </div>
        {coveredByMembership && !isPrepaid && (
          <div className="text-ink-secondary text-center mt-2" style={{ fontSize: 14 }}>
            Covered by WaveGuard {tierLabel(tier)} — no charge needed
          </div>
        )}
        {!coveredByMembership && !isPrepaid && siblingCoverage && !siblingCoverage.collectible && (
          <div className="text-ink-secondary text-center mt-2" style={{ fontSize: 14 }}>
            Covered by invoice {siblingCoveredInvoice.invoiceNumber || 'on file'}
            {siblingCoveredInvoice.siblingServiceType ? ` on the ${siblingCoveredInvoice.siblingServiceType} visit` : ''} — no charge needed
          </div>
        )}
        {/* codex round-7 P1: a covered_sibling_invoice prediction whose
            sibling invoice is still collectible (draft/sent/overdue/…) is
            NOT "no charge needed" — the combined trip invoice still has a
            real balance due, and a technician must not walk off the job
            thinking there's nothing to collect. This never mints a second
            invoice for THIS visit (the kind/verdict stays covered) — it
            just tells staff where to collect instead. */}
        {!coveredByMembership && !isPrepaid && siblingCoverage && siblingCoverage.collectible && (
          <div className="text-center mt-2" style={{ fontSize: 14, color: 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))' }}>
            {siblingCoverage.detail}
            {siblingCoverage.invoiceHref && (
              <>
                {' '}
                <a href={siblingCoverage.invoiceHref} style={{ color: 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))', textDecoration: 'underline' }}>
                  View invoice
                </a>
              </>
            )}
          </div>
        )}
        {!coveredByMembership && !isPrepaid && siblingNeedsReview && (
          <div className="text-center mt-2" style={{ fontSize: 14, color: 'var(--waves-tint-warn-ink, var(--tech-warn-text, #92400e))' }}>
            Combined-trip invoice needs review — resolve on Customer 360 before charging
          </div>
        )}
        {isPrepaid && <PrepaidNote seriesCtx={seriesCtx} service={service} amount={prepaidAmt} adminActions={adminActions} />}
        {canRecordConsultationOutcome(service) && (
          <button
            type="button"
            onClick={() => setShowOutcome(true)}
            className={buttonStyles({ density: 'comfortable', className: 'w-full mt-3' })}
            style={{ padding: '14px 12px', fontSize: 15 }}
          >
            Consultation outcome
          </button>
        )}
        {isLawn && (
          <button
            type="button"
            onClick={() => withSavedNote(() => onTreatmentPlan?.(serviceWithNote()))}
            disabled={savingNote}
            className={buttonStyles({ density: 'comfortable', className: 'w-full mt-3' })}
            style={{ padding: '14px 12px', fontSize: 15 }}
          >
            Treatment plan
          </button>
        )}

        {!service.customerId && service.awaitingCustomerLink && newCallerBooking && adminActions && (
          <NewCallerLinkPanel serviceId={service.id} onLinked={onCustomerLinked} />
        )}

        <OnSiteContactSection service={service} canMessage={adminActions} onMessage={onMessageOnSite} onClose={onClose} wrapMessage={withSavedNote} className="mt-6" />

        {/* Customer */}
        {service.customerId && (
          <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
            <div className="text-zinc-900 font-bold" style={{ fontSize: 20, marginBottom: 10 }}>Customer</div>
            <button
              type="button"
              onClick={() => {
                if (!adminActions) return setShowCustomer(true);
                withSavedNote(() => navigate?.(`/admin/customers?customerId=${encodeURIComponent(service.customerId)}`));
              }}
              disabled={savingNote}
              className="w-full flex items-start justify-between gap-3 py-3 border-b border-hairline border-solid border-zinc-200 text-left bg-transparent hover:bg-zinc-50 -mx-1 px-1 rounded-sm disabled:opacity-50"
            >
              <div className="flex-1 min-w-0">
                <div className="text-zinc-900 font-bold truncate" style={{ fontSize: 16 }}>
                  {service.customerName || 'Unknown'}
                </div>
                <div className="text-ink-secondary truncate" style={{ fontSize: 14, marginTop: 2 }}>
                  {service.customerPhone || ''}
                </div>
              </div>
              <span aria-hidden className="text-ink-secondary" style={{ fontSize: 20, lineHeight: 1 }}>›</span>
            </button>
            <EmailBouncedNote bounced={service.emailBounced} office={adminActions} className="text-alert-fg" style={{ fontSize: 14, marginTop: 10 }} />
            <CustomerMessageAction
              service={service}
              onMessage={onMessage}
              adminActions={adminActions}
              savingNote={savingNote}
              onTrigger={() => withSavedNote(() => {
                onClose?.();
                onMessage?.(serviceWithNote());
              })}
            />
            <CustomerCallAction callAction={callAction} hidden={Boolean(arrivalAlert)} />
            {(() => {
              const state = cardLinkNotice || describeCardRequestState(cardRequestInfo);
              const showSend = adminActions && !cardLinkNotice && canSendCardRequest(cardRequestInfo);
              if (!state && !showSend) return null;
              const toneClass = state?.tone === 'good'
                ? 'text-zinc-900'
                : state?.tone === 'bad'
                  ? 'text-alert-fg'
                  : 'text-ink-secondary';
              return (
                <div style={{ marginTop: 10 }}>
                  {state && (
                    <div className={toneClass} style={{ fontSize: 14 }}>
                      {state.text}
                    </div>
                  )}
                  {showSend && (
                    <button
                      type="button"
                      onClick={sendCardRequestLink}
                      disabled={cardLinkSending}
                      className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
                      style={{ padding: '14px 12px', fontSize: 15, opacity: cardLinkSending ? 0.6 : 1 }}
                    >
                      {cardLinkSending ? 'Sending...' : 'Text card / Auto Pay link'}
                    </button>
                  )}
                </div>
              );
            })()}
          </section>
        )}

        {/* Services and items */}
        <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
          <div className="text-zinc-900 font-bold" style={{ fontSize: 20, marginBottom: 10 }}>
            Services and items
          </div>
          <div className="py-3 border-b border-hairline border-zinc-200 flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-zinc-900" style={{ fontSize: 16 }}>
                {baseServiceLabel}
              </div>
              <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>
                {timeWindow}
                {service.estimatedDuration ? (timeWindow ? ' · ' : '') + `${service.estimatedDuration} mins` : ''}
              </div>
            </div>
            {adminActions && <div className="u-nums text-zinc-900 font-bold" style={{ fontSize: 16 }}>
              {formatDetailMoney(displayBasePrice, { adminActions, rawPrice, service, visitInvoice })}
            </div>}
          </div>

          {splitAppointmentAddons && appointmentAddons.map((addon) => (
            <div
              key={addon.id || addon.serviceId || addon.serviceName}
              className="py-3 border-b border-hairline border-zinc-200 flex items-start justify-between gap-3"
            >
              <div className="flex-1 min-w-0">
                <div className="text-zinc-900" style={{ fontSize: 16 }}>
                  {addon.serviceName || 'Service add-on'}
                </div>
                <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>
                  Add-on service
                </div>
              </div>
              {adminActions && <div className="u-nums text-zinc-900 font-bold" style={{ fontSize: 16 }}>
                ${(prepaidCovered ? 0 : Number(addon.estimatedPrice || 0)).toFixed(2)}
              </div>}
            </div>
          ))}

          <VisitTotalRow
            total={showTotal ? formatDetailMoney(displayTotal, { adminActions, rawPrice, service, visitInvoice }) : null}
            prepaidCovered={prepaidCovered} siblingCoverage={siblingCoverage} siblingNeedsReview={siblingNeedsReview}
          />

          {visitInvoice && (
            <div className="rounded-xs border border-hairline border-zinc-200 bg-zinc-50" style={{ padding: '10px 12px', marginTop: 2 }}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-zinc-900 font-medium" style={{ fontSize: 14 }}>
                  Invoice on file{visitInvoice.number ? ` · ${visitInvoice.number}` : ''}
                </span>
                <span className="u-nums text-zinc-900 font-medium" style={{ fontSize: 14 }}>
                  ${visitInvoice.amountDue.toFixed(2)}
                </span>
              </div>
              {adminActions && visitInvoice.lines.map((line, i) => (
                <div key={`${line.description}-${i}`} className="flex items-baseline justify-between gap-3" style={{ marginTop: 4 }}>
                  <span className="text-ink-secondary" style={{ fontSize: 14 }}>{line.description}</span>
                  <span className="u-nums text-ink-secondary" style={{ fontSize: 14 }}>${line.amount.toFixed(2)}</span>
                </div>
              ))}
              {visitInvoice.creditApplied > 0 && (
                <div className="flex items-baseline justify-between gap-3" style={{ marginTop: 4 }}>
                  <span className="text-ink-secondary" style={{ fontSize: 14 }}>Account credit applied</span>
                  <span className="u-nums text-ink-secondary" style={{ fontSize: 14 }}>−${visitInvoice.creditApplied.toFixed(2)}</span>
                </div>
              )}
              <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 6 }}>
                {visitInvoiceStatusNote(visitInvoice)}
              </div>
            </div>
          )}
        </section>

        {/* Estimate provenance — quoted vs current, plus the exact payment
            posture (annual prepay / setup fee / deposit) from the estimate.
            currentPrice null on covered visits: a "$0 vs quoted" delta is
            noise — the prepay rows below carry the real money facts. */}
        {estimateSource && (
          <EstimateProvenanceCard
            quotedTotal={estimateSource.quotedTotal}
            onetimeTotal={estimateSource.onetimeTotal}
            // Most quotes book every line as ONE appointment (primary +
            // add-ons) whose price IS the whole-visit charge — the
            // comparison stands. Only a genuinely split booking (seasonal +
            // year-round → multiple series anchors, counted server-side)
            // suppresses it: comparing one row against the whole quote
            // manufactures deltas.
            currentPrice={prepaidCovered || Number(estimateSource.linkedSeriesCount) > 1
              ? null : price}
            compareScope="visit"
            deposit={estimateSource.deposit}
            payment={estimateSource.payment}
            lines={estimateSource.lines}
            estimateRef={estimateSource.estimateSlug}
            cardsOnFile={cardsOnFile}
            adminActions={adminActions}
            style={{ marginTop: 16 }}
          />
        )}

        <PrepaidYearBox visitId={service.id} onAnswered={() => onAccessChanged?.()} />
        <VisitAgreementBanner serviceId={service.id} adminActions={adminActions} adminFetch={adminFetch} style={{ marginTop: 12 }} />
        {/* Server-computed billing lane + completion money outcome. */}
        <BillingLaneCard
          billingLane={adminActions ? service.billingLane : withoutPrediction(service.billingLane)}
          adminActions={adminActions}
          // Same handler the Customer section's button uses — one send path,
          // two entry points, so the money-gap warning can be acted on where
          // it is read instead of sending the tech hunting for the button.
          onSendCardLink={adminActions && canSendCardRequest(cardRequestInfo) && !cardLinkNotice ? sendCardRequestLink : null}
          sendingCardLink={cardLinkSending}
          style={{ marginTop: 12 }}
        />

        {/* Switch to annual prepay, on site (GATE_ONSITE_PREPAY_SWITCH). Only
            offered where it can actually be sold: a recurring visit for a
            customer who isn't already on prepay or monthly dues. Whether THIS
            series qualifies (cadence, add-ons, an existing term, what the
            prepaid year replaces) is the server's call — the sheet opens and
            renders the preview's answer rather than second-guessing it. */}
        {prepaySwitchOffered && (
          <button
            type="button"
            onClick={() => setShowPrepaySwitch(true)}
            className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
            style={{ padding: '14px 12px', fontSize: 15, marginTop: 10 }}
          >
            Switch to annual prepay
          </button>
        )}
        {showPrepaySwitch && (
          <PrepaySwitchSheet
            service={service}
            onClose={() => {
              setShowPrepaySwitch(false);
              if (prepaySwitchDirty.current) {
                prepaySwitchDirty.current = false;
                onBillingChanged?.(service);
              }
            }}
            onSaved={() => { prepaySwitchDirty.current = true; }}
          />
        )}

        {/* Date and time */}
        <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
          <div className="text-zinc-900 font-bold" style={{ fontSize: 20, marginBottom: 10 }}>
            Date and time
          </div>
          <div className="text-zinc-900" style={{ fontSize: 16 }}>
            {formatDateLong(service.scheduledDate)}
          </div>
          {timeWindow && (
            <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>
              {timeWindow}{hrs ? ` (${hrs})` : ''}
            </div>
          )}
          {service.heldAt && <div style={{ marginTop: 6 }}><OnHoldChip service={service} /></div>}
          {/* What the customer was told (the feed's `told`). */}
          {toldBadgeText(service.told, service.scheduledDate) && (
            <div style={{ marginTop: 6 }}>
              <Badge density="comfortable" data-testid="told-badge">{toldBadgeText(service.told, service.scheduledDate)}</Badge>
            </div>
          )}
        </section>

        {/* Location */}
        {service.address && (
          <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4">
            <div className="text-zinc-900 font-bold" style={{ fontSize: 20, marginBottom: 10 }}>
              Location
            </div>
            <div className="flex items-start justify-between gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-zinc-900" style={{ fontSize: 16, lineHeight: 1.3 }}>
                  {service.address.split(',')[0] || service.address}
                </div>
                <div className="text-ink-secondary" style={{ fontSize: 14, marginTop: 2 }}>
                  {service.address.split(',').slice(1).join(',').trim()}
                </div>
              </div>
              <a
                href={stopDirectionsHref(service)}
                target="_blank"
                rel="noreferrer"
                aria-label="Open in Maps"
                className={buttonStyles({ density: 'comfortable' })}
                style={{ minHeight: 44, padding: '0 14px', fontSize: 14, textDecoration: 'none' }}
              >
                Map
              </a>
            </div><GateNavigationPanel service={service} mapShown />
          </section>
        )}

        {/* Access — the stop's gate and access codes (owner ruling 2026-10-26), with Wrong code, Add gate code and Report gate issue. */}
        <ScheduleAccessSection service={service} variant="sheet" actions onChanged={onAccessChanged} />

        {/* Appointment note — editable only when the caller loaded the stored note (prevents blank-editor overwrites) */}
        <AppointmentNoteSection
          service={service}
          notesEditable={notesEditable}
          note={note}
          noteDirty={noteDirty}
          noteSavedAt={noteSavedAt}
          savingNote={savingNote}
          onChange={setNote}
          onSaveAndClose={saveAndClose}
        />

        {/* Booked on footer */}
        {service.createdAt && (
          <div className="text-center text-ink-secondary mt-8" style={{ fontSize: 14 }}>
            Booked on {formatBookedOn(service.createdAt)}
          </div>
        )}

        {/* Action buttons — Cancel/No-show only while the visit is still
            active (Codex P1 on #2717): the status route reads the CURRENT
            row as fromStatus, so offering these on a completed/cancelled
            visit lets one tap flip a finished (possibly compliance) visit
            terminal in the other direction. canCompleteService is the
            sheet's active-status predicate. */}
        <section className="mt-6 pt-4 flex flex-col gap-3">
          {canCancelVisit && (
            <>
              {!confirmingCancel ? (
                <button
                  type="button"
                  onClick={() => setConfirmingCancel(true)}
                  disabled={!!actionBusy}
                  className={buttonStyles({ density: 'comfortable', variant: 'ghost', className: 'w-full' })}
                  style={{ padding: '14px 12px', fontSize: 15 }}
                >
                  Cancel appointment
                </button>
              ) : (
                <div ref={cancelPanelRef} className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-4 py-4">
                  <div className="text-14 font-bold text-zinc-900">
                    Cancel appointment for {service.customerName || 'this customer'}? This cannot be undone.
                  </div>
                  {canCancelSeries && (
                    <div className="mt-4">
                      <div className="text-14 font-bold text-zinc-900 mb-2">Apply changes to</div>
                      <div className="space-y-2">
                        {[
                          ['this_only', 'This appointment only'],
                          ['following', 'This and following appointments'],
                          ['series', 'All appointments in series'],
                        ].map(([value, label]) => (
                          <label key={value} className="flex items-center gap-3 text-14 text-zinc-900">
                            <input
                              type="radio"
                              name="cancel-scope"
                              value={value}
                              checked={cancelScope === value}
                              disabled={!!actionBusy}
                              onChange={() => setCancelScope(value)}
                              className="h-5 w-5 accent-[var(--waves-ocean,var(--status-blue,#065a8c))]"
                            />
                            <span>{label}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                  <SkipVisitOption key={service.id} service={service} enabled={adminActions} origin="appointment sheet" onSkipped={afterSkip} />
                  <div className="mt-4">
                    <div className="text-14 font-bold text-zinc-900 mb-2">Client booking notifications</div>
                    <div className="space-y-2">
                      {[
                        ['text', 'Text message (preferred)'],
                        ['none', "Don't send a notification"],
                      ].map(([value, label]) => (
                        <label key={value} className="flex items-center gap-3 text-14 text-zinc-900">
                          <input
                            type="radio"
                            name="cancel-notification-type"
                            value={value}
                            checked={cancelNotificationType === value}
                            disabled={!!actionBusy}
                            onChange={() => setCancelNotificationType(value)}
                            className="h-5 w-5 accent-[var(--waves-ocean,var(--status-blue,#065a8c))]"
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                  <div className="mt-4 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={cancelAppointment}
                      disabled={!!actionBusy}
                      className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
                      style={{ padding: '14px 12px', fontSize: 15 }}
                    >
                      {actionBusy === 'cancel'
                        ? 'Cancelling'
                        : canCancelSeries && cancelScope !== 'this_only' ? 'Confirm cancellations' : 'Confirm cancellation'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingCancel(false)}
                      disabled={!!actionBusy}
                      className={buttonStyles({ density: 'comfortable', variant: 'ghost', className: 'w-full' })}
                      style={{ padding: '14px 12px', fontSize: 15 }}
                    >
                      Keep appointment
                    </button>
                  </div>
                  <CancelFeeNotice serviceId={service.id} scope={canCancelSeries ? cancelScope : 'this_only'} />
                </div>
              )}
            </>
          )}
          <VisitHoldControls
            key={service.id}
            service={service}
            enabled={visitHold}
            adminActions={adminActions}
            isStoredVisitGroup={isStoredVisitGroup}
            onActiveChange={setHoldFlowActive}
            onChanged={async (svc) => {
              if (noteDirty) await saveNote();
              onHoldChanged?.(svc);
              onClose?.();
            }}
          />
          <NoTreatmentOption service={service} visit={{ canCompleteService, projectBackedCompletion, isStoredVisitGroup, actionBusy, savingNote, adminActions }} beforeOpen={withSavedNote} onActiveChange={setHoldFlowActive} onCompleted={onBillingChanged} />
          {canRainOut && (
            <button
              type="button"
              onClick={() => withSavedNote(() => setShowRainOut(true))}
              disabled={!!actionBusy || savingNote}
              className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
              style={{ padding: '14px 12px', fontSize: 15 }}
            >
              Quick Move Appointment
            </button>
          )}
          {adminActions && (
            <button
              type="button"
              onClick={() => withSavedNote(() => onBookNext?.(serviceWithNote()))}
              disabled={savingNote}
              className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
              style={{ padding: '14px 12px', fontSize: 15 }}
            >
              Book next appointment
            </button>
          )}
        </section>
      </div>

      {/* Technician-only read-only customer details; office users jump straight to Customer 360. */}
      {showCustomer && service.customerId && (
        <MobileCustomerDetailSheet customerId={service.customerId} focusServiceId={service.id}
          onClose={() => setShowCustomer(false)} />
      )}

      {showOutcome && service.id && (
        <ConsultationOutcomeSheet
          serviceId={service.id}
          customerName={service.customerName}
          request={adminFetch}
          theme="light"
          onClose={() => setShowOutcome(false)}
          onSaved={() => setShowOutcome(false)}
        />
      )}

      <DetailRainOutOverlay
        show={showRainOut}
        service={service}
        arrivalAlert={arrivalAlert}
        adminActions={adminActions}
        committedRef={rainOutCommitted}
        onDismissRainOut={() => setShowRainOut(false)}
        onCloseSheet={onClose}
        onRescheduled={onRescheduled}
      />
    </div>,
    document.body,
  );
}

// GATE_NEW_CALLER_BOOKING: a visit booked by address waits for its customer.
// Link customer finds the caller in Customers and links the visit
// (PUT /admin/schedule/new-caller/:id/link); the confirmation text goes out
// unless the office unticks it.
function NewCallerLinkPanel({ serviceId, onLinked }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [searchFailed, setSearchFailed] = useState(false);
  const [picked, setPicked] = useState(null);
  const [sendConfirmation, setSendConfirmation] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const term = query.trim();
    setResults(null);
    setSearchFailed(false);
    if (!open || term.length < 2) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      adminFetch(`/admin/customers?search=${encodeURIComponent(term)}&limit=10`)
        .then((data) => {
          if (cancelled) return;
          setResults(Array.isArray(data?.customers) ? data.customers : []);
          setSearchFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          setResults(null);
          setSearchFailed(true);
        });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [open, query]);

  const nameOf = (customer) => [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'This customer';
  const link = async () => {
    if (!picked || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await adminFetch(`/admin/schedule/new-caller/${serviceId}/link`, {
        method: 'PUT',
        body: JSON.stringify({ customerId: picked.id, sendConfirmation }),
      });
      if (result?.warning) showScheduleSaveNotice(result.warning);
      onLinked?.(result);
    } catch (err) {
      setError(err?.message || 'The visit was not linked. Try again.');
      setBusy(false);
    }
  };

  return (
    <section className="mt-4 rounded-[14px] border border-[var(--border-default,#d7e4ef)] bg-[var(--surface-primary,white)] p-4" aria-label="Link customer">
      <div className="text-zinc-900 font-medium" style={{ fontSize: 20, marginBottom: 10 }}>
        Customer
      </div>
      <div className="text-ink-secondary" style={{ fontSize: 14 }}>
        New caller: no customer is linked yet. The call-recording agent links one after the call, or you can link it here.
      </div>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className={buttonStyles({ density: 'comfortable', className: 'w-full mt-3' })}
          style={{ fontSize: 14, minHeight: 44 }}
        >
          Link customer
        </button>
      ) : (
        <div className="mt-3 flex flex-col" style={{ gap: 8 }}>
          <SearchInput
            aria-label="Search customers"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPicked(null); }}
          />
          {searchFailed && (
            <div className="text-alert-fg" style={{ fontSize: 14 }}>The search did not load. Type again to retry.</div>
          )}
          {Array.isArray(results) && results.length === 0 && (
            <div className="text-ink-secondary" style={{ fontSize: 14 }}>No customer matches.</div>
          )}
          {Array.isArray(results) && results.length > 0 && (
            <ul className="flex flex-col" style={{ gap: 4, listStyle: 'none', margin: 0, padding: 0 }}>
              {results.map((customer) => (
                <li key={customer.id}>
                  <button
                    type="button"
                    aria-pressed={picked?.id === customer.id}
                    onClick={() => setPicked(customer)}
                    className={`w-full text-left border border-hairline border-solid rounded-sm px-3 ${picked?.id === customer.id ? 'border-[var(--waves-ocean)] bg-[var(--waves-ice)]' : 'border-[var(--border-default)] bg-[var(--surface-primary)]'}`}
                    style={{ fontSize: 14, minHeight: 44 }}
                  >
                    {nameOf(customer)}{customer.phone ? ` · ${customer.phone}` : ''}{customer.address ? ` · ${customer.address}` : ''}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {picked && (
            <>
              <label className="flex items-center text-zinc-900" style={{ fontSize: 14, gap: 8, minHeight: 44 }}>
                <input type="checkbox" checked={sendConfirmation} onChange={(e) => setSendConfirmation(e.target.checked)} style={{ width: 18, height: 18 }} />
                Send the confirmation text
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={link}
                className={buttonStyles({ density: 'comfortable', className: 'w-full' })}
                style={{ fontSize: 14, minHeight: 44 }}
              >
                {busy ? 'Linking…' : `Link to ${nameOf(picked)}`}
              </button>
            </>
          )}
          {error && <div role="alert" className="text-alert-fg" style={{ fontSize: 14 }}>{error}</div>}
        </div>
      )}
    </section>
  );
}
