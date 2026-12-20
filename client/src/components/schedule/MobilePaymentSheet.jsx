// Payment method picker — mobile-only, full-screen sheet opened from
// MobileCheckoutSheet's "Charge $X.XX" button.
//
// Tender rows each open a dedicated Square-style sheet:
//   Tap to Pay           → native Stripe Terminal (WavesPay deep link; in-page
//                          inside the Waves Admin app)
//   Cash                 → MobileCashTenderSheet (numpad + Tender)
//   Check                → MobileCheckTenderSheet (optional note + Record Payment)
//   Manual Credit Card   → MobileManualCardSheet  (in-app Stripe card entry)
//   Card on File         → MobileCardOnFileSheet  (saved cards + Charge)
//   Invoice              → send SMS + email pay link (no sheet)
//
// A technician takes cards only (owner 2026-11-04, technician visibility
// audit D4 A): Tap to Pay, manual card entry, and Card on File when the
// server marks this invoice chargeable for it (GATE_TECH_CARD_ON_FILE: its
// own visit today, completed). Cash, Check and Invoice are office
// work for a technician; the sheet says the office records cash and checks.
//
// Cash App Pay was removed per operator request.
//
// Audit focus:
// - Tap to Pay: launches a deep link into the WavesPay iOS app. What
//   happens on Android / desktop / when the deep link doesn't resolve?
//   Confirm there's a fallback path so the operator isn't stuck.
// - Sheet stacking: this sheet opens four child tender sheets. Confirm
//   only one is open at a time, and that closing a tender sheet returns
//   to this sheet (not to the underlying checkout sheet).
// - Invoice + token handoff: invoiceId and invoiceToken are passed in
//   from MobileCheckoutSheet. Each tender sheet uses these for the
//   relevant POST. Verify nothing here re-creates an invoice (would
//   duplicate the bill).
// - Manual / Cash / Check tender record-payment endpoints: confirm each
//   is idempotent on the (invoiceId, amount, method, externalRef) tuple
//   so a network retry doesn't double-record.

import { createPortal } from 'react-dom';
import { X, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { launchTapToPay } from '../../lib/tapToPay';
import { getAdminUser } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { isBrowserOffline, offlineBlockMessage, useOfflineStatus } from '../../lib/adminOfflineCore';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import useModalFocus from '../../hooks/useModalFocus';
import MobileManualCardSheet from './MobileManualCardSheet';
import MobileCashTenderSheet from './MobileCashTenderSheet';
import MobileCheckTenderSheet from './MobileCheckTenderSheet';
import MobileCardOnFileSheet from './MobileCardOnFileSheet';

function buildPaymentSheetMethods({
  isAdmin,
  invoiceToken,
  techCardOnFile,
  hideInvoiceTender,
  sendingInvoice,
  offline,
  onCash,
  onCheck,
  onManualCard,
  onCardOnFile,
  onInvoice,
}) {
  return [
    ...(isAdmin ? [
      { key: 'cash', label: 'Cash', onClick: onCash },
      { key: 'check', label: 'Check', onClick: onCheck },
    ] : []),
    // Manual card entry uses the public /pay/:token flow, which stays admin-only
    // so permanent public payment bearer links are never handed to technicians.
    ...(invoiceToken
      ? [{ key: 'manual_cc', label: 'Manual Credit Card Entry', onClick: onManualCard, disabled: offline }]
      : []),
    ...(isAdmin || techCardOnFile
      ? [{ key: 'card_on_file', label: 'Card on File', onClick: onCardOnFile, disabled: offline }]
      : []),
    ...(hideInvoiceTender || !isAdmin ? [] : [{
      key: 'invoice',
      label: 'Invoice',
      subtitle: sendingInvoice ? 'Sending…' : offline ? 'Requires connection' : 'Send SMS + email',
      onClick: onInvoice,
      disabled: sendingInvoice || offline,
    }]),
  ];
}

const SAFARI_POLL_DELAYS_MS = [0, 1500, 3500, 7000, 12000];

async function fetchSafariReturnInvoice(API_BASE, invoiceId) {
  try {
    const r = await fetch(`${API_BASE}/admin/invoices/${encodeURIComponent(invoiceId)}`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` },
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function isInvoicePaidStatus(inv) {
  const status = String(inv?.status || '').toLowerCase();
  return status === 'paid' || status === 'prepaid';
}

function useSafariTapToPayReturnPoll({
  API_BASE, awaitingSafariReturn, setAwaitingSafariReturn, invoiceId, chargingRef, setCharging, setError, onChargeSuccess, onClose,
}) {
  const [checkingSafariPayment, setCheckingSafariPayment] = useState(false);
  const checkingSafariRef = useRef(false);
  const settledInvoiceRef = useRef(null);
  const latestRef = useRef({ API_BASE, chargingRef, setAwaitingSafariReturn, setCharging, setError, onChargeSuccess, onClose });
  latestRef.current = { API_BASE, chargingRef, setAwaitingSafariReturn, setCharging, setError, onChargeSuccess, onClose };

  useEffect(() => {
    if (!awaitingSafariReturn || !invoiceId) return undefined;
    let cancelled = false;
    let activeTimer = null;
    const targetKey = String(invoiceId);
    const clearLocks = () => {
      const cur = latestRef.current;
      checkingSafariRef.current = false;
      cur.chargingRef.current = false;
      setCheckingSafariPayment(false);
      cur.setCharging(false);
      cur.setAwaitingSafariReturn(false);
    };
    const settlePaid = (inv) => {
      clearLocks();
      if (settledInvoiceRef.current === targetKey) return;
      settledInvoiceRef.current = targetKey;
      const cur = latestRef.current;
      cur.onChargeSuccess?.({ paymentIntentId: inv?.stripe_payment_intent_id || null });
      cur.onClose?.();
    };
    const step = async (idx) => {
      const inv = await fetchSafariReturnInvoice(latestRef.current.API_BASE, invoiceId);
      if (cancelled) return;
      if (isInvoicePaidStatus(inv)) { settlePaid(inv); return; }
      const nextIdx = idx + 1;
      if (nextIdx < SAFARI_POLL_DELAYS_MS.length) {
        activeTimer = setTimeout(() => { void step(nextIdx); }, SAFARI_POLL_DELAYS_MS[nextIdx] - SAFARI_POLL_DELAYS_MS[idx]);
        return;
      }
      clearLocks();
      latestRef.current.setError('No Tap to Pay payment recorded yet. Confirm before tapping again, or pick another payment method.');
    };
    const pollSafariReturn = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (checkingSafariRef.current || settledInvoiceRef.current === targetKey) return;
      checkingSafariRef.current = true;
      setCheckingSafariPayment(true);
      void step(0);
    };
    document.addEventListener('visibilitychange', pollSafariReturn);
    window.addEventListener('pageshow', pollSafariReturn);
    window.addEventListener('focus', pollSafariReturn);
    return () => {
      cancelled = true;
      if (activeTimer) clearTimeout(activeTimer);
      checkingSafariRef.current = false;
      document.removeEventListener('visibilitychange', pollSafariReturn);
      window.removeEventListener('pageshow', pollSafariReturn);
      window.removeEventListener('focus', pollSafariReturn);
    };
  }, [awaitingSafariReturn, invoiceId]);

  return { checkingSafariPayment, checkingSafariRef };
}

function TapToPaySection({ offline, charging, checkingPayment = false, sendingInvoice, onTapToPay }) {
  const disabled = charging || checkingPayment || sendingInvoice || offline;
  return (
    <>
      {offline && (
        <div
          role="alert"
          data-testid="payment-offline-block"
          className="mt-4 rounded-sm border border-hairline border-[#C8312F] bg-white px-3 py-2 text-14 text-[#C8312F]"
        >
          {offlineBlockMessage('charge')}
        </div>
      )}
      <div
        className="mt-5 rounded-md border-hairline border-zinc-200 bg-white"
        style={{
          padding: '20px 16px 16px',
          boxShadow: '0 1px 3px rgba(0,0,0,0.04), 0 4px 10px rgba(0,0,0,0.04)',
        }}
      >
        <button
          type="button"
          onClick={onTapToPay}
          disabled={disabled}
          className="w-full bg-zinc-900 text-white font-medium rounded-full u-focus-ring"
          style={{ padding: '16px 20px', fontSize: 16, opacity: disabled ? 0.6 : 1 }}
        >
          {checkingPayment
            ? 'Checking payment…'
            : charging
              ? 'Opening Tap to Pay…'
              : 'Tap to Pay on iPhone'}
        </button>
        <div
          className="text-center text-ink-tertiary"
          style={{ fontSize: 13, marginTop: 10 }}
        >
          Powered by Stripe Terminal
        </div>
      </div>
    </>
  );
}

export default function MobilePaymentSheet({
  service,
  invoiceId,
  invoiceToken,
  amount,
  onClose,
  onInvoiceSent,
  onChargeSuccess,
  onPrepaidRecorded,
  desktopVisible = false,
  hideInvoiceTender = false,
  stackedOverSheet = false,
}) {
  const [charging, setCharging] = useState(false);
  const [awaitingSafariReturn, setAwaitingSafariReturn] = useState(false);
  const [sendingInvoice, setSendingInvoice] = useState(false);
  const [showManualCard, setShowManualCard] = useState(false);
  const [showCash, setShowCash] = useState(false);
  const [showCheck, setShowCheck] = useState(false);
  const [showCardOnFile, setShowCardOnFile] = useState(false);
  const [error, setError] = useState(null);
  const [techCardOnFile, setTechCardOnFile] = useState(false);
  const chargingRef = useRef(false);
  const sendingInvoiceRef = useRef(false);

  const API_BASE = import.meta.env.VITE_API_URL || '/api';
  const { checkingSafariPayment, checkingSafariRef } = useSafariTapToPayReturnPoll({
    API_BASE, awaitingSafariReturn, setAwaitingSafariReturn, invoiceId, chargingRef, setCharging, setError, onChargeSuccess, onClose,
  });
  // Missing or unknown role fails closed to the technician's card-only list:
  // the server refuses the office tenders to anyone but an admin.
  const isAdmin = useIsStaffAdmin();
  const offline = useOfflineStatus();
  const subSheetOpen = showManualCard || showCash || showCheck || showCardOnFile;
  // Keep one checkout action active until the native result or Safari poll
  // settles. Each nested form owns Back and Escape, including its busy lock.
  const checkoutBusy = sendingInvoice || charging || checkingSafariPayment;
  const dialogRef = useModalFocus(
    Boolean(service && invoiceId),
    () => { if (!checkoutBusy && !subSheetOpen) onClose?.(); },
    !subSheetOpen,
  );

  useEffect(() => {
    if (isAdmin || !invoiceId) return undefined;
    let live = true;
    fetch(`${API_BASE}/admin/invoices/${encodeURIComponent(invoiceId)}`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((inv) => { if (live) setTechCardOnFile(inv?.tech_card_on_file === true); })
      .catch(() => {});
    return () => { live = false; };
  }, [API_BASE, invoiceId, isAdmin]);

  if (!service || !invoiceId) return null;

  async function handleSendInvoice() {
    if (sendingInvoiceRef.current || sendingInvoice) return;
    if (isBrowserOffline()) {
      setError(offlineBlockMessage('invoice_send'));
      return;
    }
    sendingInvoiceRef.current = true;
    setSendingInvoice(true);
    setError(null);
    await holdReloadWhileSending('invoice-send', async () => {
      try {
        // This tender fires right after MobileCheckoutSheet minted the
        // invoice — a FIRST delivery by definition, same contract as the
        // desktop create-and-send path (AdminInvoicesPage's handleCreate).
        // No internal legacy request shape (AGENTS.md): every /:id/send
        // caller states its intent explicitly now, never posts with no body.
        const r = await fetch(`${API_BASE}/admin/invoices/${invoiceId}/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
          },
          body: JSON.stringify({ firstDelivery: true, checkoutSendInvoice: true }),
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || 'Failed to send invoice');
        }
        // A first delivery that finds the invoice already owned by another
        // live delivery (the completion, a concurrent send, or — pre-push
        // audit P1 #4633 — another first-delivery request that won this
        // exact claim race) comes back ok:true with already_delivered/
        // queued_delivery/in_progress instead of a thrown error — same
        // no-op-success shape the desktop create path reads via
        // sendOutcomeMessage. Nothing left to do here but proceed exactly as
        // if this tender's own SMS+email had just gone out.
        sendingInvoiceRef.current = false;
        setSendingInvoice(false);
        onInvoiceSent?.();
      } catch (e) {
        setError(e.message || 'Failed to send invoice');
        sendingInvoiceRef.current = false;
        setSendingInvoice(false);
      }
    });
  }

  async function handleTapToPay() {
    if (chargingRef.current || charging || checkingSafariRef.current || checkingSafariPayment) return;
    if (isBrowserOffline()) {
      setError(offlineBlockMessage('charge'));
      return;
    }
    chargingRef.current = true;
    setCharging(true);
    setAwaitingSafariReturn(false);
    setError(null);
    try {
      const outcome = await launchTapToPay(invoiceId);
      if (outcome?.inApp) {
        // Waves Admin took the payment over this page: finish the way the
        // other card tenders do.
        chargingRef.current = false;
        setCharging(false);
        if (outcome.status === 'succeeded') {
          onChargeSuccess?.({ paymentIntentId: outcome.paymentIntentId });
          onClose?.();
          return;
        }
        if (outcome.status === 'failed') {
          setError(outcome.message || 'Tap to Pay did not go through. Try again or pick another way to pay.');
        }
        return;
      }
      // Safari: control is handed off to the native iOS shell. Keep the sheet
      // open for the deep-link return, and reset `charging` once Safari regains
      // visibility/focus so a cancelled or failed handoff never wedges the button.
      setAwaitingSafariReturn(true);
    } catch (e) {
      setError(e.message || 'Failed to open Tap to Pay');
      chargingRef.current = false;
      setCharging(false);
      setAwaitingSafariReturn(false);
    }
  }

  const methods = buildPaymentSheetMethods({
    isAdmin,
    invoiceToken,
    techCardOnFile,
    hideInvoiceTender,
    sendingInvoice,
    offline,
    onCash: () => setShowCash(true),
    onCheck: () => setShowCheck(true),
    onManualCard: () => setShowManualCard(true),
    onCardOnFile: () => setShowCardOnFile(true),
    onInvoice: handleSendInvoice,
  });

  return createPortal(
    <>
      <div
        ref={dialogRef}
        inert={subSheetOpen ? '' : undefined}
        aria-hidden={subSheetOpen}
        role="dialog"
        aria-modal="true"
        aria-label="Take payment"
        className={`fixed inset-0 ${stackedOverSheet ? 'z-[1020]' : 'z-[110]'} bg-white overflow-y-auto overscroll-contain ${desktopVisible ? '' : 'md:hidden'}`}
      >
        {/* Header */}
        <div
          className="box-border sticky top-0 z-[1] shrink-0 bg-white border-b border-hairline border-zinc-200 flex items-center px-3"
          style={{ height: 'calc(56px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
        >
          <button
            type="button"
            onClick={() => onClose?.()}
            disabled={checkoutBusy}
            aria-label="Close"
            className="flex items-center justify-center h-11 w-11 u-focus-ring text-zinc-900 disabled:opacity-50"
          >
            <X size={22} strokeWidth={1.75} />
          </button>
          <div className="flex-1" />
        </div>

        <div className="px-5 pt-8 pb-10 mx-auto" style={{ maxWidth: 560 }}>
          {/* Amount */}
          <div
            className="text-zinc-900"
            style={{ fontSize: 64, fontWeight: 400, letterSpacing: '-0.02em', lineHeight: 1 }}
          >
            ${amount.toFixed(2)}
          </div>
          <div
            className="text-ink-tertiary"
            style={{ fontSize: 14, marginTop: 10 }}
          >
            ${amount.toFixed(2)}
          </div>

          {/* Tap to Pay card */}
          <TapToPaySection offline={offline} charging={charging} checkingPayment={checkingSafariPayment} onTapToPay={handleTapToPay} sendingInvoice={sendingInvoice} />
          {error && (
            <div
              className="text-alert-fg text-center"
              style={{ fontSize: 13, marginTop: 8 }}
            >
              {error}
            </div>
          )}

          {/* Tender rows */}
          <div className="mt-6 bg-white">
            {methods.map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={m.onClick}
                disabled={checkoutBusy || m.disabled}
                className={
                  'w-full flex items-center justify-between py-4 border-b border-hairline border-zinc-200 text-left u-focus-ring bg-white ' +
                  (m.disabled ? 'opacity-60 cursor-not-allowed' : 'active:bg-zinc-50')
                }
              >
                <span
                  className={
                    'font-medium ' +
                    (m.disabled ? 'text-ink-tertiary' : 'text-zinc-900')
                  }
                  style={{ fontSize: 15 }}
                >
                  {m.label}
                </span>
                <div className="flex items-center gap-2">
                  {m.subtitle && (
                    <span
                      className="text-ink-tertiary"
                      style={{ fontSize: 14 }}
                    >
                      {m.subtitle}
                    </span>
                  )}
                  <ChevronRight size={16} className="text-ink-tertiary" />
                </div>
              </button>
            ))}
          </div>
          {!isAdmin && (
            <div className="text-ink-tertiary" style={{ fontSize: 14, marginTop: 12 }}>
              Cash or check: the office records it.
            </div>
          )}
        </div>
      </div>

      {showManualCard && invoiceToken && (
        <MobileManualCardSheet
          desktopVisible={desktopVisible}
          stackedOverSheet={stackedOverSheet}
          invoiceToken={invoiceToken}
          amount={amount}
          onClose={() => setShowManualCard(false)}
          onChargeSuccess={(r) => {
            onChargeSuccess?.(r);
            onClose?.();
          }}
        />
      )}

      {showCash && (
        <MobileCashTenderSheet
          desktopVisible={desktopVisible}
          stackedOverSheet={stackedOverSheet}
          invoiceId={invoiceId}
          amount={amount}
          onClose={() => setShowCash(false)}
          onRecorded={(r) => {
            onPrepaidRecorded?.(r);
            onClose?.();
          }}
        />
      )}

      {showCheck && (
        <MobileCheckTenderSheet
          desktopVisible={desktopVisible}
          stackedOverSheet={stackedOverSheet}
          invoiceId={invoiceId}
          amount={amount}
          onClose={() => setShowCheck(false)}
          onRecorded={(r) => {
            onPrepaidRecorded?.(r);
            onClose?.();
          }}
        />
      )}

      {showCardOnFile && (
        <MobileCardOnFileSheet
          desktopVisible={desktopVisible}
          stackedOverSheet={stackedOverSheet}
          service={service}
          invoiceId={invoiceId}
          onClose={() => setShowCardOnFile(false)}
          onChargeSuccess={(r) => {
            onChargeSuccess?.(r);
            onClose?.();
          }}
        />
      )}
    </>,
    document.body,
  );
}
