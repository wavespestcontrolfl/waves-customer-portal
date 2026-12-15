// client/src/components/billing/AutopayCard.jsx
//
// Customer-facing autopay control card. Surfaces autopay state
// (enabled / disabled / paused), saved card on file, billing day,
// and a pause-until date picker. Lets the customer toggle autopay,
// pause/resume, change saved card, or set a different monthly
// billing day. Used inside the customer portal billing tab.
//
// Endpoints:
//   GET  /api/billing/autopay               (state)
//   PUT  /api/billing/autopay               (enable/disable/pause/billing-day)
//
// Server orchestrators (Codex follows via api.put):
//   server/routes/customer-autopay.js       (rate-limited 6 ops/min
//                                             per customer)
//   server/services/billing-cron.js         (the cron that respects
//                                             whatever this card sets)
//
// Customer-facing styling (CLAUDE.md): warm tone — no admin monochrome.
//
// Audit focus:
// - Optimistic toggle vs server confirm: the autopay switch should
//   roll back on PUT failure (auth expired, rate-limit hit, network
//   drop). Otherwise the customer sees autopay "on" while the server
//   has it off — they get billed nothing next month and don't know
//   why.
// - Pause-until date picker: dates must be ET-anchored
//   (etDateString / addETDays). A UTC date here means a customer in
//   FL who picks "pause through Friday" might resume on Thursday
//   night ET if the cron uses UTC midnight.
// - Billing-day change: changing from day 5 to day 25 mid-month —
//   confirm we don't fire BOTH days. The cron should track the LAST
//   billed cycle, not just "is today the billing day".
// - Card-on-file change: must invalidate the prior card's autopay
//   intent. A leftover intent on an old card = silent failed retries
//   the customer doesn't see.
// - SaveCardConsent linkage: confirm autopay enable cannot succeed
//   without a recorded consent row in payment_method_consents (legal
//   requirement for stored-card auto-billing).
// - Customer can only modify their own autopay: GET/PUT must filter
//   by the authenticated session's customer_id, not accept a
//   customer_id in the body.
// - Rate limit (6 ops/min) — confirm the limit returns a clean error
//   the UI can surface ("too many changes, try again in a minute"),
//   not a generic 429 that looks like a network failure.
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { COLORS as B, FONTS, CUSTOMER_SECTION_LABEL } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import api from '../../utils/api';
import { cardBrandLabel } from '../../lib/cardBrand';
import { etDateString, addETDays } from '../../lib/timezone';
import { getStripe } from '../../lib/stripeLoader';
import { microdepositSavedPhrases } from '../../lib/microdeposit';
import {
  buildSetupIntentReturnUrl,
  clearReturnedSetupIntent,
  getReturnedSetupIntent,
  redirectToSetupIntentAction,
  setupIntentIncompleteMessage,
} from '../../lib/stripeSetupActions';
import SaveCardConsent from './SaveCardConsent';
import WalletCardSaveButton, { bindPaymentTabChange } from './WalletCardSaveButton';
import { annualPrepayRenewalLine } from '../../lib/annualPrepayRenewal';
import Icon from '../Icon';
import { useBiometricLock } from '../BiometricGate';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useModalFocus from '../../hooks/useModalFocus';

const MAX_AUTOPAY_PAUSE_DAYS = 60;

function pauseUntilValidationError(until) {
  if (!until) return 'Pick a date';
  const now = new Date();
  if (until <= etDateString(now)) return 'Date must be in the future';
  if (until > etDateString(addETDays(now, MAX_AUTOPAY_PAUSE_DAYS))) {
    return `Auto Pay can be paused for up to ${MAX_AUTOPAY_PAUSE_DAYS} days.`;
  }
  return '';
}

// Bank rows arrive under BOTH aliases — the server guards handle 'ach'
// and 'us_bank_account' equally (Codex #2706 r6), and the portal UI must
// too or alias rows lose the pending/failed affordances.
// FOUR aliases, matching server/services/autopay-eligibility.js
// isBankMethodType ('bank' / 'bank_account' are the defensive aliases the
// server already treats as bank) — GH codex #3556 r3.
const isBankMethod = (t) => {
  const v = String(t || '').toLowerCase();
  return v === 'ach' || v === 'us_bank_account' || v === 'bank' || v === 'bank_account';
};

// Local alias kept for the many call sites below; values come from the
// shared customer palette (this used to be a hand-copied hex block).
const PORTAL_BILLING = CUSTOMER_SURFACE;

const AUTOPAY_CARD_STYLE = {
  background: PORTAL_BILLING.surface,
  border: `1px solid ${PORTAL_BILLING.border}`,
  borderRadius: 8,
  boxShadow: 'none',
  padding: 20,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  fontFamily: FONTS.body,
};

function AutopayStateCard({ icon = 'card', tone = 'brand', title, message, actionLabel, onAction }) {
  const labelTone = tone === 'danger' ? { color: B.red, borderColor: `${B.red}33` } : {};
  return (
    <div data-glass="card" style={AUTOPAY_CARD_STYLE}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, ...labelTone }}>
            <Icon name={icon} size={14} strokeWidth={2} />
            Auto Pay
          </div>
          <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: PORTAL_BILLING.text, lineHeight: 1.25 }}>
            {title}
          </div>
          {message && (
            <div style={{ marginTop: 4, fontSize: 14, color: PORTAL_BILLING.muted, lineHeight: 1.45 }}>
              {message}
            </div>
          )}
        </div>
      </div>
      {actionLabel && onAction && (
        <button type="button" onClick={onAction} data-glass="chip" style={{
          alignSelf: 'flex-start',
          minHeight: 44,
          padding: '9px 13px',
          borderRadius: 8,
          border: `1px solid ${PORTAL_BILLING.borderStrong}`,
          background: PORTAL_BILLING.surface,
          color: PORTAL_BILLING.text,
          fontSize: 14,
          fontWeight: 700,
          cursor: 'pointer',
        }}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}

/**
 * AutopayCard — customer-facing autopay transparency + controls.
 *
 * 3 visual states: active (green), paused (amber), disabled (neutral).
 * Controls: toggle on/off, pause until date, change card, change billing day.
 */
// openRequest: { modal: 'card', seq } — the Payment Methods list's
// "Replace card" hands off to THIS card's method picker, so replacing is
// the existing atomic workflow (choose/add → server repoints Auto Pay in
// one transaction → old card untouched until then). onOpenRequestHandled
// lets the parent clear the request so a later remount doesn't replay it.
// customer: the /me customer — its annualPrepay ({ termEnd, renewalDeclined,
// awaitsInstallation, … }) drives the renewal copy, since billing_mode stays
// 'annual_prepay' after the customer declines renewal.
// Annual rate review (dark, GATE_RATE_REVIEW): a delivered rate change the
// nightly apply has not written yet — the upcoming rate, the next charge at
// it and the notice it came from. The server omits rate_changes when there
// is none.
function UpcomingRateChanges({ changes, formatDate }) {
  if (!Array.isArray(changes) || !changes.length) return null;
  return (
    <div data-testid="rate-review-upcoming" data-glass="soft" style={{ margin: '12px 0', padding: '12px 14px', borderRadius: 10, border: `1px solid ${PORTAL_BILLING.borderStrong}`, background: PORTAL_BILLING.surface }}>
      <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: PORTAL_BILLING.muted, marginBottom: 6 }}>Upcoming rate</div>
      {changes.map((change) => (
        <div key={change.noticePath} style={{ padding: '4px 0' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: PORTAL_BILLING.text, lineHeight: 1.4 }}>
            {change.service ? `${change.service}: ` : ''}{change.next} per {change.unit} from {formatDate(change.effectiveDate)}
          </div>
          <div style={{ fontSize: 16, color: PORTAL_BILLING.muted, lineHeight: 1.45 }}>
            Now {change.current} per {change.unit}.{' '}
            {/* exact next charge for monthly dues only; else the start date */}
            {rateChangeChargeLine(change, formatDate)}{' '}
            <a href={change.noticePath} style={{ color: PORTAL_BILLING.text, fontWeight: 700 }}>View notice</a>
          </div>
        </div>
      ))}
    </div>
  );
}

// The "next charge" sentence of the upcoming-rate line (annual rate review).
// Only the monthly dues carry an exact next charge (amount and date, from
// the server's surcharge authority); an application is charged after it
// is done and may bill with other services, and a prepaid renewal is
// recorded by the office — those state when the new rate starts.
const RATE_STARTS = {
  application: (when) => `The new rate applies from your first application on or after ${when}.`,
  year: (when) => `The new rate starts when your prepaid plan renews on ${when}.`,
  month: (when) => `The new rate starts ${when}.`,
};

function rateChangeChargeLine(change, formatDate) {
  const charge = change.nextCharge;
  if (!charge) return (RATE_STARTS[change.unit] || RATE_STARTS.month)(formatDate(change.effectiveDate));
  const split = charge.surcharge > 0 ? ` ($${Number(charge.base).toFixed(2)} + $${Number(charge.surcharge).toFixed(2)} credit card surcharge)` : '';
  return `Next charge at the new rate: $${Number(charge.total).toFixed(2)}${split} on ${formatDate(charge.date)}.`;
}

async function persistAutopaySetupIntent({ setupIntent, state, resetAddCard, load, setSelectedCard, setModal, setSaving, setErr }) {
  if (!setupIntent?.payment_method) return;
  setSaving(true);
  setErr('');
  try {
    const saved = await api.saveStripeCard(setupIntent.payment_method, setupIntent.id);
    const newId = saved?.card?.id;
    resetAddCard();
    await load();
    if (newId) {
      setSelectedCard(newId);
      await api.updateAutopay({
        autopay_payment_method_id: newId,
        ...(state === 'disabled' ? { autopay_enabled: true } : {}),
      });
      await load();
      setModal(null);
    }
  } catch (e) { setErr(e.message || 'Failed to save card'); }
  setSaving(false);
}

function lockAutopayElement(paymentElementRef, setSaving, active) {
  setSaving(active);
  try { paymentElementRef.current?.update?.({ readOnly: active }); } catch { /* element gone */ }
}

function isAutopaySaveBlocked(saving, stripeReady, walletCtx) {
  return saving || !stripeReady || (walletCtx.enabled && !walletCtx.agreed);
}

function useResetOnBiometricLock(active, onReset) {
  const locked = useBiometricLock();
  const resetRef = useRef(onReset);
  resetRef.current = onReset;
  useEffect(() => {
    if (locked && active) resetRef.current();
  }, [locked, active]);
}

async function initializeAutopayCardElement({
  seq, addCardSeqRef, addCardTimerRef, mountRef, stripeRef, elementsRef,
  paymentElementRef, setAchOffered, setAddMethodType, setWalletCtx,
  setStripeReady, setErr, setAddingCard,
}) {
  try {
    // card_or_bank is a REQUEST — the server downgrades to card-only
    // while GATE_PORTAL_ACH_AUTOPAY is off; the echoed paymentMethodTypes
    // decides the bank affordances.
    const setupData = await api.createSetupIntent('card_or_bank');
    if (seq !== addCardSeqRef.current) return;
    const bankOffered = (setupData.paymentMethodTypes || []).includes('us_bank_account');
    setAchOffered(bankOffered);
    // Bank first (owner 2026-11-01): the Payment Element lists the bank tab
    // first, so the authorization shown at mount must be the bank (ACH) one
    // — never rely on Stripe firing a 'change' event at mount.
    setAddMethodType(bankOffered ? 'us_bank_account' : 'card');
    const stripe = await getStripe(setupData.publishableKey);
    if (seq !== addCardSeqRef.current) return;
    stripeRef.current = stripe;
    const elements = stripe.elements({ clientSecret: setupData.clientSecret, appearance: { theme: 'stripe' } });
    elementsRef.current = elements;
    setWalletCtx({ enabled: Boolean(setupData.walletCardSave), stripe, elements, agreed: false });
    addCardTimerRef.current = setTimeout(() => {
      addCardTimerRef.current = null;
      if (seq !== addCardSeqRef.current || !mountRef.current) return;
      const pe = elements.create('payment', {
        layout: { type: 'tabs' },
        paymentMethodOrder: ['us_bank_account', 'card', 'apple_pay', 'google_pay'],
      });
      pe.mount(mountRef.current);
      paymentElementRef.current = pe;
      pe.on('ready', () => { if (seq === addCardSeqRef.current) setStripeReady(true); });
      // Consent copy follows the selected tab — the box the customer
      // sees must be the text that gets snapshotted.
      bindPaymentTabChange(pe, bankOffered ? 'us_bank_account' : 'card', setAddMethodType, () => setWalletCtx((p) => (p.agreed ? { ...p, agreed: false } : p)));
    }, 100);
  } catch (e) {
    if (seq !== addCardSeqRef.current) return;
    setErr(e.message || 'Failed to initialize payment form');
    setAddingCard(false);
  }
}

export default function AutopayCard({
  onStateChange, openRequest = null, onOpenRequestHandled, embedded = false, customer,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [modal, setModal] = useState(null); // 'pause' | 'card' | 'day' | null
  const [pauseUntil, setPauseUntil] = useState('');
  const [pauseReason, setPauseReason] = useState('');
  const [selectedCard, setSelectedCard] = useState('');
  const [selectedDay, setSelectedDay] = useState(1);
  const [addingCard, setAddingCard] = useState(false);
  const [stripeReady, setStripeReady] = useState(false);
  // Portal ACH (gated server-side): the Payment Element tab drives the
  // consent copy (card vs ACH authorization — not interchangeable), the
  // setup-intent response decides whether the bank tab exists at all, and
  // bankPending renders the micro-deposit notice after a deferred save.
  const [addMethodType, setAddMethodType] = useState('card');
  const [walletCtx, setWalletCtx] = useState({ enabled: false, stripe: null, elements: null, agreed: false });
  // Server said the selected method has no enrollment-qualifying consent
  // row (409 consent_required) — hold the patch, show the authorization
  // copy, and re-submit with consent_accepted once the box is ticked.
  const [consentPrompt, setConsentPrompt] = useState(null); // { patch, methodType } | null
  const [consentChecked, setConsentChecked] = useState(false);
  const [achOffered, setAchOffered] = useState(false);
  const [bankPending, setBankPending] = useState(false);
  const [bankVerifyUrl, setBankVerifyUrl] = useState('');
  const [bankMicrodepositType, setBankMicrodepositType] = useState(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const paymentElementRef = useRef(null);
  const mountRef = useRef(null);
  const processedReturnRef = useRef(false);
  const addCardSeqRef = useRef(0);
  const addCardTimerRef = useRef(null);

  // Monotonic sequence: the setup-return effect's load() races the mount
  // load() — a slow pre-save response resolving last would repaint the card
  // with stale Auto Pay state. Only the latest-issued load may write.
  const loadSeqRef = useRef(0);
  const load = () => {
    const seq = ++loadSeqRef.current;
    return api.getAutopay()
      .then((d) => {
        if (seq !== loadSeqRef.current) return;
        setData(d);
        setSelectedCard(d.autopay_payment_method_id || '');
        setSelectedDay(d.billing_day || 1);
        onStateChange?.(d);
      })
      .catch((e) => {
        if (seq !== loadSeqRef.current) return;
        setErr(e.message || 'Failed to load autopay');
        onStateChange?.({ state: 'unknown', loadError: true });
      })
      .finally(() => { if (seq === loadSeqRef.current) setLoading(false); });
  };

  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (modal !== 'card' && addingCard) resetAddCard();
  }, [modal]);

  const handledOpenSeqRef = useRef(null);
  useEffect(() => {
    if (!openRequest?.seq || loading || !data) return;
    if (handledOpenSeqRef.current === openRequest.seq) return;
    handledOpenSeqRef.current = openRequest.seq;
    setErr('');
    setModal(openRequest.modal || 'card');
    onOpenRequestHandled?.(openRequest.seq);
  }, [openRequest?.seq, loading, data]);

  useEffect(() => {
    if (processedReturnRef.current) return;
    const returned = getReturnedSetupIntent('autopay_add_card');
    if (!returned) return;

    processedReturnRef.current = true;
    setSaving(true);
    setErr('');
    api.saveStripeCard(null, returned.setupIntentId)
      .then(async (saved) => {
        const newId = saved?.card?.id;
        if (newId) {
          await api.updateAutopay({
            autopay_payment_method_id: newId,
            autopay_enabled: true,
          });
        }
        clearReturnedSetupIntent();
        await load();
        setModal(null);
      })
      .catch((e) => {
        setErr(e.message || 'Failed to finish bank account setup');
      })
      .finally(() => setSaving(false));
  }, []);

  const resetAddCard = () => {
    addCardSeqRef.current += 1;
    if (addCardTimerRef.current) { clearTimeout(addCardTimerRef.current); addCardTimerRef.current = null; }
    if (paymentElementRef.current) { try { paymentElementRef.current.unmount(); } catch { /* already unmounted */ } }
    paymentElementRef.current = null;
    elementsRef.current = null;
    stripeRef.current = null;
    setWalletCtx({ enabled: false, stripe: null, elements: null, agreed: false });
    setAddingCard(false);
    setStripeReady(false);
  };
  useResetOnBiometricLock(addingCard, resetAddCard);

  const retryLoad = () => {
    setLoading(true);
    setErr('');
    load();
  };

  if (loading) {
    return (
      <AutopayStateCard
        icon="card"
        title="Loading Auto Pay"
        message="Checking saved payment method and billing schedule."
      />
    );
  }
  if (!data) {
    return (
      <AutopayStateCard
        icon="warning"
        tone="danger"
        title="Could not load Auto Pay"
        message={err || 'Try again to view and manage automatic billing.'}
        actionLabel="Try Again"
        onAction={retryLoad}
      />
    );
  }

  const rawState = data.state;
  const state = ['active', 'paused', 'disabled'].includes(rawState) ? rawState : 'disabled';
  const { next_charge_date, next_charge_amount, monthly_rate, payment_methods = [], paused_until } = data;
  // Per-application customers pay per completed visit — there is no monthly
  // charge to project, so never fall back to monthly_rate for them (the
  // server also sends next_charge_amount/date as null).
  const perApplicationBilling = data.billing_mode === 'per_application';
  // Annual prepay is term-covered — no monthly charge runs either; the saved
  // method is used at renewal.
  const annualPrepayBilling = data.billing_mode === 'annual_prepay';
  // Explicit per-visit lanes invoice each completed service (saved method
  // collects per invoice) — the monthly cron skips them too, so the monthly
  // projection copy is wrong for them as well (Codex r6). NULL modes the
  // SERVER resolved non-monthly (non_monthly_billing — the client has no
  // tier to resolve with) read as per-visit for copy too: the cron skips
  // them and their visits invoice individually, so falling back to a
  // monthly_rate "Next charge" would promise a charge that never runs
  // (Codex r9).
  const perVisitBilling = data.billing_mode === 'per_visit' || data.billing_mode === 'one_time'
    || (data.non_monthly_billing === true && !perApplicationBilling && !annualPrepayBilling);
  const nonMonthlyBilling = perApplicationBilling || annualPrepayBilling || perVisitBilling;
  const nextChargeAmount = Number(next_charge_amount ?? (nonMonthlyBilling ? 0 : monthly_rate) ?? 0);
  // NULL monthly_rate = unpriced (manual quote pending), never a real $0.00
  // charge — the server sends next_charge_amount/date as null and the cron
  // will not charge, so promising "Next charge: $0.00" would be false.
  const monthlyUnpriced = !nonMonthlyBilling && !(nextChargeAmount > 0);
  // Surcharge disclosure lives here now that the healthy-state banner above is
  // hidden — this card is the only place an active autopay customer sees the
  // base + credit-card-surcharge breakdown before the charge runs.
  const nextChargeBase = Number(data.next_charge_base_amount ?? 0);
  const nextChargeSurcharge = Number(data.next_charge_surcharge_amount ?? 0);
  const activeCard = payment_methods.find((p) => p.id === data.autopay_payment_method_id)
    || payment_methods.find((p) => p.is_default)
    || payment_methods[0];
  // The method picker's confirm button names the kind of method picked: a
  // bank row confirmed with "Use this card" misled (UI audit 2026-11-02).
  const pickedMethod = payment_methods.find((p) => p.id === selectedCard);
  const useMethodLabel = !pickedMethod
    ? 'Use this payment method'
    : (isBankMethod(pickedMethod.method_type) ? 'Use this bank account' : 'Use this card');

  // Status dot is a live indicator (owner directive 2026-07-06): blinking
  // green = charges are running automatically, solid red = they are not.
  const themeMap = {
    active: { bg: PORTAL_BILLING.soft, border: PORTAL_BILLING.softBorder, dot: B.green, label: 'Active' },
    paused: { bg: `${B.orange}10`, border: `${B.orange}33`, dot: B.red, label: 'Paused' },
    disabled: { bg: PORTAL_BILLING.page, border: PORTAL_BILLING.border, dot: B.red, label: 'Off' },
  };
  const theme = themeMap[state];

  // next_charge_date / paused_until are DATE columns ('YYYY-MM-DD' or
  // UTC-midnight ISO) — parse at noon so the label doesn't render a day
  // early for viewers behind UTC (same trap PortalPage.parseDate guards).
  const formatDate = (s) => {
    if (!s) return 'Not scheduled';
    const dateKey = typeof s === 'string' ? s.split('T')[0] : etDateString(new Date(s));
    const d = new Date(`${dateKey}T12:00:00`);
    if (Number.isNaN(d.getTime())) return 'Not scheduled';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const runUpdate = async (patch) => {
    setSaving(true); setErr('');
    try {
      await api.updateAutopay(patch);
      await load();
      setModal(null);
    } catch (e) {
      if (e.status === 409 && e.code === 'consent_required') {
        // Not an error state — the method just needs its recurring-charge
        // authorization on record. Fresh unchecked box every time: the tick
        // IS the consent event being recorded.
        setConsentChecked(false);
        setConsentPrompt({ patch, methodType: e.methodType || 'card' });
      } else {
        setErr(e.message || 'Update failed');
      }
    }
    setSaving(false);
  };

  const toggleAutopay = () => runUpdate({ autopay_enabled: !data.autopay_enabled });

  const enableAutopay = () => {
    const methodId = selectedCard || activeCard?.id;
    if (!methodId) {
      setErr('Add a payment method before enabling Auto Pay.');
      setModal('card');
      return;
    }
    runUpdate({ autopay_enabled: true, autopay_payment_method_id: methodId });
  };

  const submitPause = async () => {
    const errMsg = pauseUntilValidationError(pauseUntil);
    if (errMsg) { setErr(errMsg); return; }
    setSaving(true); setErr('');
    try { await api.pauseAutopay(pauseUntil, pauseReason || null); await load(); setModal(null); setPauseUntil(''); setPauseReason(''); }
    catch (e) { setErr(e.message || 'Pause failed'); }
    setSaving(false);
  };

  const submitResume = async () => {
    setSaving(true); setErr('');
    try { await api.resumeAutopay(); await load(); } catch (e) { setErr(e.message || 'Resume failed'); }
    setSaving(false);
  };

  const startAddCard = () => {
    const seq = ++addCardSeqRef.current;
    if (addCardTimerRef.current) { clearTimeout(addCardTimerRef.current); addCardTimerRef.current = null; }
    setErr('');
    setAddingCard(true);
    setStripeReady(false);
    setAddMethodType('card');
    setBankPending(false);
    return initializeAutopayCardElement({
      seq, addCardSeqRef, addCardTimerRef, mountRef, stripeRef, elementsRef,
      paymentElementRef, setAchOffered, setAddMethodType, setWalletCtx,
      setStripeReady, setErr, setAddingCard,
    });
  };

  const finishSavedSetupIntent = (setupIntent) => persistAutopaySetupIntent({
    setupIntent, state, resetAddCard, load, setSelectedCard, setModal, setSaving, setErr,
  });

  const submitNewCard = async () => {
    if (!stripeRef.current || !elementsRef.current) return;
    setSaving(true); setErr('');
    try {
      const { error, setupIntent } = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: buildSetupIntentReturnUrl('autopay_add_card') },
        redirect: 'if_required',
      });
      if (error) { setErr(error.message); setSaving(false); return; }
      // Micro-deposit fallback (portal ACH): handled BEFORE the generic
      // redirect (Codex #2706 r1) — redirectToSetupIntentAction follows
      // hosted_verification_url, which would navigate away without ever
      // persisting the pending row or the ACH consent. The server saves
      // the bank account as PENDING (consent recorded, enrollment deferred
      // to the verification webhook) — it can't be put in charge of Auto
      // Pay yet, so no auto-select; the notice carries the hosted
      // verification link instead of the redirect.
      const awaitingMicrodeposits = setupIntent?.status === 'requires_action'
        && setupIntent?.next_action?.type === 'verify_with_microdeposits';
      if (awaitingMicrodeposits && setupIntent.payment_method) {
        await api.saveStripeCard(setupIntent.payment_method, setupIntent.id);
        setBankVerifyUrl(setupIntent?.next_action?.verify_with_microdeposits?.hosted_verification_url || '');
        setBankMicrodepositType(setupIntent?.next_action?.verify_with_microdeposits?.microdeposit_type || null);
        resetAddCard();
        setModal(null);
        setBankPending(true);
        await load();
        setSaving(false);
        return;
      }
      if (redirectToSetupIntentAction(setupIntent)) return;
      if (!setupIntent || setupIntent.status !== 'succeeded') {
        setErr(setupIntentIncompleteMessage('enabling Auto Pay'));
        setSaving(false);
        return;
      }
      if (setupIntent && setupIntent.payment_method) {
        await finishSavedSetupIntent(setupIntent);
        return;
      }
    } catch (e) { setErr(e.message || 'Failed to save card'); }
    setSaving(false);
  };

  const card = AUTOPAY_CARD_STYLE;

  // Glass tags for the two button kinds — inert while no glass theme is
  // mounted on <html>, so gate-off rendering is untouched.
  const btnGlass = (kind = 'primary') =>
    kind === 'primary' ? { 'data-glass-accent': '' } : { 'data-glass': 'chip' };

  const btn = (kind = 'primary') => ({
    padding: '10px 14px', borderRadius: 8, fontSize: 14, fontWeight: 700,
    cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.6 : 1,
    border: kind === 'primary' ? 'none' : `1px solid ${PORTAL_BILLING.borderStrong}`,
    background: kind === 'primary' ? PORTAL_BILLING.text : PORTAL_BILLING.surface,
    color: kind === 'primary' ? '#fff' : PORTAL_BILLING.text,
    minHeight: 44,
  });

  const errorBanner = err ? (
    <div style={{ color: B.red, fontSize: 14, padding: 10, background: `${B.red}10`, border: `1px solid ${B.red}33`, borderRadius: 8 }}>
      {err}
    </div>
  ) : null;

  return (
    <div id="billing-autopay" {...(embedded ? {} : { 'data-glass': 'card' })} style={embedded ? { marginTop: 16, paddingTop: 16, borderTop: '1px solid #E7E2D7' } : card}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
        <div>
          {/* Embedded in Payment Methods (owner 08-28) the card's own
              eyebrow is dropped — the parent card already carries one. */}
          {!embedded && <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <span data-glass="chip" style={CUSTOMER_SECTION_LABEL}>
              <Icon name="card" size={14} strokeWidth={2} />
              Auto Pay / {theme.label}
            </span>
          </div>}
          {/* Eyebrow / short title / muted subline — the same header rhythm
              as Plan Charges and Payment Methods. The old 18px title carried
              the whole explanatory sentence (08-28 sub-header pass). */}
          {(() => {
            const head = state === 'active'
              ? (perApplicationBilling
                ? ['Auto Pay is on', 'Your saved payment method is charged after each application.']
                : annualPrepayBilling
                  // Codex r2 P1: a declined plan won't renew — never promise a renewal charge.
                  ? ['Auto Pay is on', annualPrepayRenewalLine(customer, formatDate, 'Your plan is prepaid; your saved method is used at renewal.')]
                  : perVisitBilling
                    ? ['Payment method saved', 'We send an invoice after each completed service.']
                    : monthlyUnpriced
                    ? ['Auto Pay is on', 'Your monthly rate is being finalized, so no charge is scheduled yet.']
                    // No date → drop the "on <date>" clause instead of
                    // rendering "on Not scheduled" (eyeball 07-12 finding 4).
                    : formatDate(next_charge_date) === 'Not scheduled'
                      ? [`Next charge: $${nextChargeAmount.toFixed(2)}`, null]
                      : [`Next charge: $${nextChargeAmount.toFixed(2)} on ${formatDate(next_charge_date)}`, null])
              : state === 'paused'
                ? [`Paused until ${formatDate(paused_until)}`, null]
                : ['Auto Pay is off', 'Charges will not run automatically.'];
            return (
              <>
                <div style={{ marginTop: 6, fontSize: 20, fontWeight: 700, color: PORTAL_BILLING.text, lineHeight: 1.25 }}>{head[0]}</div>
                {head[1] && <div style={{ fontSize: 14, color: PORTAL_BILLING.muted, marginTop: 4, lineHeight: 1.45 }}>{head[1]}</div>}
              </>
            );
          })()}
          {state === 'active' && nextChargeSurcharge > 0 && (
            <div style={{ fontSize: 14, color: PORTAL_BILLING.muted, marginTop: 5 }}>
              ${nextChargeBase.toFixed(2)} + ${nextChargeSurcharge.toFixed(2)} credit card surcharge
            </div>
          )}
        </div>
      </div>

      <UpcomingRateChanges changes={data.rate_changes} formatDate={formatDate} />

      {!modal && errorBanner}

      {!modal && bankPending && (
        <div style={{ padding: 10, background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 8, fontSize: 14, color: PORTAL_BILLING.body, marginBottom: 10 }}>
          Bank account saved. Stripe will send {microdepositSavedPhrases(bankMicrodepositType).deposits} in 1–2 business days — once you {microdepositSavedPhrases(bankMicrodepositType).confirmStep}, the account is verified and Auto Pay can use it.
          {bankVerifyUrl && (
            <>
              {' '}
              <a href={bankVerifyUrl} target="_blank" rel="noopener noreferrer" style={{ color: PORTAL_BILLING.body, fontWeight: 700 }}>
                {microdepositSavedPhrases(bankMicrodepositType).linkLabel}
              </a>
              {' '}{microdepositSavedPhrases(bankMicrodepositType).arrival}.
            </>
          )}
        </div>
      )}

      {/* Actions fill the row (owner 08-28: centered, not a stub button
          hugging the left edge). */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
        {state === 'active' && (
          <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving} onClick={() => setModal('manage')}>
            Manage Auto Pay
          </button>
        )}
        {state === 'paused' && (
          <>
            <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving} onClick={submitResume}>Resume now</button>
            <button type="button" {...btnGlass('secondary')} style={btn('secondary')} disabled={saving} onClick={toggleAutopay}>Turn off</button>
          </>
        )}
        {state === 'disabled' && (
          <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving} onClick={enableAutopay}>Turn on Auto Pay</button>
        )}
      </div>

      {modal && (
        <Modal title={
          modal === 'manage' ? 'Manage Auto Pay' :
          modal === 'pause' ? 'Pause Auto Pay' :
          modal === 'card' ? (state === 'disabled' ? 'Set up Auto Pay' : 'Change Auto Pay method') :
          'Change billing day'
        } dismissible={!saving} onClose={() => { setModal(null); setErr(''); }}>
          {errorBanner}
          {modal === 'manage' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button type="button" {...btnGlass('secondary')} style={{ ...btn('secondary'), width: '100%' }} disabled={saving} onClick={() => setModal('pause')}>Pause payments</button>
              <button type="button" {...btnGlass('secondary')} style={{ ...btn('secondary'), width: '100%' }} disabled={saving} onClick={() => setModal('card')}>Change payment method</button>
              {/* The billing day is a monthly-charge setting; per-application, prepaid and per-visit plans have no charge day. */}
              <button type="button" {...btnGlass('secondary')} hidden={nonMonthlyBilling} style={{ ...btn('secondary'), width: '100%' }} disabled={saving} onClick={() => setModal('day')}>Change billing day</button>
              <button type="button" {...btnGlass('secondary')} style={{ ...btn('secondary'), width: '100%' }} disabled={saving} onClick={toggleAutopay}>Turn off</button>
            </div>
          )}
          {modal === 'pause' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <label htmlFor="autopay-pause-until" style={{ fontSize: 14, color: PORTAL_BILLING.body, fontWeight: 600 }}>Pause until</label>
              <input id="autopay-pause-until" type="date" value={pauseUntil} onChange={(e) => setPauseUntil(e.target.value)}
                min={etDateString(addETDays(new Date(), 1))} max={etDateString(addETDays(new Date(), MAX_AUTOPAY_PAUSE_DAYS))}
                style={{ padding: 10, fontSize: 16, border: `1px solid ${PORTAL_BILLING.borderStrong}`, borderRadius: 8 }} />
              <div style={{ fontSize: 14, color: PORTAL_BILLING.muted }}>Up to 60 days</div>
              <label htmlFor="autopay-pause-reason" style={{ fontSize: 14, color: PORTAL_BILLING.body, fontWeight: 600 }}>Reason (optional)</label>
              <textarea id="autopay-pause-reason" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} rows={2}
                placeholder="e.g. Out of town for the month"
                style={{ padding: 10, fontSize: 16, border: `1px solid ${PORTAL_BILLING.borderStrong}`, borderRadius: 8, fontFamily: FONTS.body }} />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" {...btnGlass('secondary')} style={btn('secondary')} disabled={saving} onClick={() => setModal(null)}>Cancel</button>
                <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving || !pauseUntil} onClick={submitPause}>
                  {saving ? 'Saving...' : 'Pause'}
                </button>
              </div>
            </div>
          )}

          {modal === 'card' && !addingCard && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {payment_methods.length === 0 ? (
                <div style={{ fontSize: 14, color: PORTAL_BILLING.muted }}>
                  No payment methods on file yet. Add one before Auto Pay can run.
                </div>
              ) : (
                payment_methods.map((pm) => {
                  // A micro-deposit bank account can't be put in charge of
                  // Auto Pay until verification clears (the server refuses
                  // it too) — shown, but not selectable. Same for a failed
                  // verification.
                  const pendingBank = isBankMethod(pm.method_type) && ['pending_verification', 'verification_failed'].includes(pm.ach_status);
                  return (
                    <label key={pm.id} style={{
                      display: 'flex', alignItems: 'center', gap: 10, padding: 12,
                      border: `1px solid ${selectedCard === pm.id ? PORTAL_BILLING.softBorder : PORTAL_BILLING.borderStrong}`,
                      background: selectedCard === pm.id ? PORTAL_BILLING.soft : PORTAL_BILLING.surface,
                      borderRadius: 8, cursor: pendingBank ? 'not-allowed' : 'pointer',
                      opacity: pendingBank ? 0.6 : 1,
                    }}>
                      <input type="radio" name="autopay-card" checked={selectedCard === pm.id}
                        disabled={pendingBank}
                        onChange={() => setSelectedCard(pm.id)} />
                      <span style={{ fontSize: 14, color: PORTAL_BILLING.body }}>
                        {isBankMethod(pm.method_type)
                          ? `${pm.bank_name || 'Bank account'} ending in ${pm.last4}${pm.ach_status === 'verification_failed' ? ' - verification failed' : (pendingBank ? ' - verification pending' : '')}`
                          : `${cardBrandLabel(pm.brand)} ending in ${pm.last4}${pm.exp_month && pm.exp_year ? ` - exp ${String(pm.exp_month).padStart(2, '0')}/${String(pm.exp_year).slice(-2)}` : ''}`}
                      </span>
                    </label>
                  );
                })
              )}
              <button type="button" {...btnGlass('secondary')} style={{ ...btn('secondary'), alignSelf: 'flex-start' }} disabled={saving} onClick={startAddCard}>
                Add payment method
              </button>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" {...btnGlass('secondary')} style={btn('secondary')} disabled={saving} onClick={() => setModal(null)}>Cancel</button>
                {payment_methods.length > 0 && (
                  <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving || !selectedCard}
                    onClick={() => runUpdate({
                      autopay_payment_method_id: selectedCard,
                      ...(state === 'disabled' ? { autopay_enabled: true } : {}),
                    })}>
                    {saving ? 'Saving...' : useMethodLabel}
                  </button>
                )}
              </div>
            </div>
          )}

          {modal === 'card' && addingCard && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <WalletCardSaveButton enabled={walletCtx.enabled} visible={addMethodType !== 'us_bank_account'} agreed={walletCtx.agreed} busy={saving} stripe={walletCtx.stripe} elements={walletCtx.elements} returnUrl={buildSetupIntentReturnUrl('autopay_add_card')} onConfirmingChange={(a) => lockAutopayElement(paymentElementRef, setSaving, a)} onSaved={finishSavedSetupIntent} onError={setErr} />
              <div ref={mountRef} style={{ minHeight: 180 }} />
              {!stripeReady && <div style={{ fontSize: 14, color: PORTAL_BILLING.muted }}>Loading payment form...</div>}
              {achOffered && (
                <div style={{ fontSize: 14, color: PORTAL_BILLING.muted }}>
                  Bank payments have no card surcharge.
                </div>
              )}
              {/* Save-method authorization — interactive when digital wallets are enabled
                  so a wallet tap can never bypass consent; locked otherwise. */}
              <SaveCardConsent locked={!walletCtx.enabled} checked={walletCtx.agreed} disabled={saving} onChange={(v) => setWalletCtx((p) => ({ ...p, agreed: v }))} methodType={addMethodType} />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" {...btnGlass('secondary')} style={btn('secondary')} disabled={saving} onClick={resetAddCard}>Back</button>
                <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={isAutopaySaveBlocked(saving, stripeReady, walletCtx)} onClick={submitNewCard}>
                  {saving ? 'Saving...' : (addMethodType === 'us_bank_account' ? 'Save bank account' : 'Save card')}
                </button>
              </div>
            </div>
          )}

          {modal === 'day' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <label htmlFor="autopay-billing-day" style={{ fontSize: 14, color: PORTAL_BILLING.body, fontWeight: 600 }}>Charge day of month (1-28)</label>
              <input id="autopay-billing-day" type="number" inputMode="numeric" min={1} max={28} value={selectedDay}
                onChange={(e) => setSelectedDay(parseInt(e.target.value) || 1)}
                style={{ padding: 10, fontSize: 16, border: `1px solid ${PORTAL_BILLING.borderStrong}`, borderRadius: 8 }} />
              <div style={{ fontSize: 14, color: PORTAL_BILLING.muted }}>
                Auto Pay runs on this day each month. Max is the 28th so every month is covered.
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" {...btnGlass('secondary')} style={btn('secondary')} disabled={saving} onClick={() => setModal(null)}>Cancel</button>
                <button type="button" {...btnGlass('primary')} style={btn('primary')} disabled={saving || selectedDay < 1 || selectedDay > 28}
                  onClick={() => runUpdate({ billing_day: selectedDay })}>
                  {saving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {consentPrompt && (
        <Modal title="Authorize Auto Pay" onClose={() => setConsentPrompt(null)}>
          <div style={{ fontSize: 14, color: PORTAL_BILLING.muted, lineHeight: 1.5 }}>
            This payment method was saved without an Auto Pay authorization.
            Review and accept the authorization below to use it for automatic billing.
          </div>
          <SaveCardConsent
            checked={consentChecked}
            onChange={setConsentChecked}
            methodType={consentPrompt.methodType}
            headline="Use this payment method for Auto Pay"
          />
          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button type="button" {...btnGlass('secondary')} style={btn('secondary')} onClick={() => setConsentPrompt(null)}>Cancel</button>
            <button
              type="button"
              {...btnGlass('primary')}
              style={btn('primary')}
              disabled={saving || !consentChecked}
              onClick={() => {
                const patch = { ...consentPrompt.patch, consent_accepted: true };
                setConsentPrompt(null);
                runUpdate(patch);
              }}
            >
              {saving ? 'Saving...' : 'Agree & Turn On'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// dismissible=false while a save runs: closing mid-save cleared the error and
// hid the result while the save went on (UI audit 2026-11-02, UI-06).
// Escape is still captured, so it cannot reach a handler behind the dialog.
function Modal({ title, children, onClose, dismissible = true }) {
  const biometricLocked = useBiometricLock();
  const close = dismissible ? onClose : () => {};
  // Mounted only while open, so lock unconditionally except while Face ID lock
  // covers the screen — portals mount under document.body, outside the lock's
  // inert container.
  useLockBodyScroll(!biometricLocked);
  // Dialog contract for keyboard/AT users: focus is trapped, Escape closes,
  // and the overlay announces as a modal — click-the-scrim alone left
  // keyboard users stranded behind an unlabeled layer.
  const dialogRef = useModalFocus(!biometricLocked, close);
  if (biometricLocked || typeof document === 'undefined') return null;
  // Portaled to <body>: under glass the host card carries backdrop-filter
  // (and a hover transform), which turns it into the containing block for
  // position:fixed children — the scrim would cover only the card.
  return createPortal(
    <div data-glass-scrim="" style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 'calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))',
    }} onClick={close}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={title} data-glass="modal" onClick={(e) => e.stopPropagation()} style={{
        background: PORTAL_BILLING.surface, borderRadius: 8, padding: 20, maxWidth: 460, width: '100%',
        display: 'flex', flexDirection: 'column', gap: 14, fontFamily: FONTS.body,
        border: `1px solid ${PORTAL_BILLING.border}`,
        boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
        // The body behind is scroll-locked, so on short viewports (landscape
        // phones, small screens with the Payment Element open) the dialog
        // itself must scroll or the bottom controls become unreachable.
        maxHeight: 'min(92dvh, 92vh)', overflowY: 'auto', WebkitOverflowScrolling: 'touch',
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontSize: 16, fontWeight: 700, color: PORTAL_BILLING.text }}>{title}</div>
          <button type="button" aria-label="Close" onClick={close} disabled={!dismissible} data-glass="chip" style={{
            background: PORTAL_BILLING.surface,
            border: `1px solid ${PORTAL_BILLING.borderStrong}`,
            borderRadius: 8,
            cursor: dismissible ? 'pointer' : 'not-allowed',
            opacity: dismissible ? 1 : 0.5,
            color: PORTAL_BILLING.muted,
            width: 44,
            height: 44,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}>
            <Icon name="close" size={20} strokeWidth={2} />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
}
