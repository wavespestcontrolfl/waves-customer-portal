import { useEffect, useRef, useState } from 'react';
import { CARD_SURCHARGE_DISCLOSURE } from '../estimate/PaymentPreferenceButtons';

// Reusable Apple Pay & Google Pay card-saving button for SetupIntent flows
// (Estimates, Secure Appointment links, and Customer Portal Add Card).
//
// Invariants (owner 2026-12-14 ALL REC + Fable 5.2 + pre-push Codex review):
//  - Dark behind GATE_WALLET_CARD_SAVE (enabled=false -> renders nothing, mounts nothing).
//  - Hidden on tech in-person phone handoff (hideWallets=true -> renders nothing, mounts nothing).
//  - Bank stays #1: visible only when the customer is on the Card tab (visible=true).
//  - Zero unconsented saves: button stays hidden and click/confirm fail closed unless agreed===true.
//  - Stripe Link stays off (link: 'never'); Apple Pay recurringPaymentRequest is intentionally
//    omitted on SetupIntents so we never show a misleading $0/month sheet for variable per-service,
//    surcharge-dependent, paused, prepay, or save-only flows (SetupIntent usage='off_session'
//    saves the wallet card cleanly for off-session charges).
//  - Shared in-flight lock via onConfirmingChange so parents lock manual submit, tender tabs,
//    consent, and modal dismissal while Stripe confirms and server finalization runs.
const CONSENT_REQUIRED_MSG = 'Please check the authorization box before using Apple Pay or Google Pay.';
const DEFAULT_CONSENT_HINT = 'Check the authorization box below to save with Apple Pay or Google Pay.';

export function bindPaymentTabChange(paymentElement, initialType, setMethodType, clearConsent) {
  let activeType = initialType;
  paymentElement.on('change', (event) => {
    const nextType = event?.value?.type || 'card';
    if (nextType === activeType) return;
    activeType = nextType;
    setMethodType(nextType);
    clearConsent();
  });
}

// `books`: the page books the visit right after the save, so the button says so.
export function buildWalletSaveExpressOptions(books) {
  const type = books ? 'book' : 'plain';
  return {
    buttonTheme: { applePay: 'black', googlePay: 'black' },
    buttonType: { applePay: type, googlePay: type },
    buttonHeight: 48,
    paymentMethodOrder: ['applePay', 'googlePay'],
    paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never' },
  };
}

function walletAvailableFromReady(ev) {
  const methods = ev?.availablePaymentMethods;
  return Boolean(methods?.applePay || methods?.googlePay);
}

function failExpress(event, onError, message) {
  if (typeof event?.paymentFailed === 'function') event.paymentFailed({ reason: 'fail' });
  if (message && typeof onError === 'function') onError(message);
}

function notifyConfirming(refs, setConfirming, active) {
  refs.confirming.current = active;
  setConfirming(active);
  const cb = refs.callbacks.current.onConfirmingChange;
  if (typeof cb === 'function') cb(active);
}

// Synchronous click gate (Apple Pay requires resolve/reject within 1s).
function handleWalletClick(event, refs) {
  if (!refs.agreed.current) {
    event?.reject?.();
    refs.callbacks.current.onError?.(CONSENT_REQUIRED_MSG);
    return;
  }
  if (refs.busy.current || refs.confirming.current) {
    event?.reject?.();
    return;
  }
  event?.resolve?.();
}

async function runWalletSaveConfirm({ event, stripe, elements, refs, setConfirming }) {
  const { onBeforeConfirm, onSaved, onError, returnUrl } = refs.callbacks.current;
  if (!refs.agreed.current) {
    failExpress(event, onError, CONSENT_REQUIRED_MSG);
    return;
  }
  if (refs.busy.current || refs.confirming.current) {
    failExpress(event, onError, '');
    return;
  }
  notifyConfirming(refs, setConfirming, true);
  try {
    if (typeof onBeforeConfirm === 'function' && (await onBeforeConfirm()) === false) {
      failExpress(event, null, '');
      return;
    }
    const { error, setupIntent } = await stripe.confirmSetup({
      elements,
      confirmParams: { return_url: returnUrl || window.location.href },
      redirect: 'if_required',
    });
    if (error) {
      failExpress(event, onError, error.message || 'We could not save that wallet card. Try typing your card or bank details below.');
      return;
    }
    if (setupIntent?.status === 'succeeded') {
      if (typeof onSaved === 'function') await onSaved(setupIntent);
      return;
    }
    failExpress(event, onError, 'That wallet card could not be saved. Try typing your card details below.');
  } catch (err) {
    failExpress(event, onError, err?.message || 'We could not save that wallet card. Try again.');
  } finally {
    notifyConfirming(refs, setConfirming, false);
  }
}

function mountWalletExpress({ books, mountNode, stripe, elements, refs, setAvailable, setConfirming }) {
  let cancelled = false;
  let express;
  try {
    express = elements.create('expressCheckout', buildWalletSaveExpressOptions(books));
    express.on('ready', (ev) => {
      if (!cancelled) setAvailable(walletAvailableFromReady(ev));
    });
    express.on('click', (event) => handleWalletClick(event, refs));
    express.on('confirm', async (event) => {
      if (cancelled) {
        failExpress(event, null, '');
        return;
      }
      await runWalletSaveConfirm({ event, stripe, elements, refs, setConfirming });
    });
    express.mount(mountNode);
  } catch {
    if (!cancelled) setAvailable(false);
  }
  return () => {
    cancelled = true;
    try { express?.destroy?.(); } catch { /* element already unmounted */ }
  };
}

export default function WalletCardSaveButton(props) {
  const {
    enabled, hideWallets, blocked, busy, stripe, elements,
    returnUrl, onBeforeConfirm, onSaved, onError, onConfirmingChange, consentHint, books,
  } = { consentHint: DEFAULT_CONSENT_HINT, ...props };
  const visible = props.visible !== false;
  const agreed = props.agreed === true && visible && !blocked;
  const mountRef = useRef(null);
  const refs = useRef({
    agreed: { current: agreed },
    busy: { current: Boolean(busy) },
    confirming: { current: false },
    callbacks: { current: { onBeforeConfirm, onSaved, onError, onConfirmingChange, returnUrl } },
  }).current;
  const [available, setAvailable] = useState(false);
  const [confirming, setConfirming] = useState(false);

  refs.agreed.current = agreed;
  refs.busy.current = Boolean(busy);
  refs.callbacks.current = { onBeforeConfirm, onSaved, onError, onConfirmingChange, returnUrl };

  const allowed = Boolean(enabled && !hideWallets);

  useEffect(() => {
    if (!allowed || !stripe || !elements || !mountRef.current) {
      setAvailable(false);
      return undefined;
    }
    return mountWalletExpress({
      books,
      mountNode: mountRef.current,
      stripe,
      elements,
      refs,
      setAvailable,
      setConfirming,
    });
  }, [allowed, books, stripe, elements, refs]);

  if (!allowed) return null;

  const ready = visible && available;
  const showButton = ready && agreed;
  // Ticked, a tap that books skips the Confirm button, where the surcharge sentence usually sits.
  const note = agreed ? books && CARD_SURCHARGE_DISCLOSURE : consentHint;
  const lockStyle = confirming || busy ? { opacity: 0.65, pointerEvents: 'none' } : { opacity: 1, pointerEvents: 'auto' };

  return (
    <div data-testid="wallet-card-save-wrapper">
      {ready && note && (
        <div
          data-testid="wallet-card-save-consent-hint"
          style={{ fontSize: 14, color: '#3E5B73', lineHeight: 1.45, marginBottom: 12 }}
        >
          {note}
        </div>
      )}
      <div
        ref={mountRef}
        data-testid="wallet-card-save-mount"
        style={{ display: showButton ? 'block' : 'none', ...lockStyle }}
      />
      {showButton && (
        <div style={{ fontSize: 14, color: '#52677A', textAlign: 'center', margin: '8px 0 12px' }}>
          Or enter card details below
        </div>
      )}
    </div>
  );
}
