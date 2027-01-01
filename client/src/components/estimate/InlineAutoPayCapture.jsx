import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import { ACH_CONSENT_TEXT, AFTER_VISIT_CARD_CONSENT_TEXT, AFTER_VISIT_PREPAY_ACH_CONSENT_TEXT, AFTER_VISIT_PREPAY_CARD_CONSENT_TEXT, CARD_CONSENT_TEXT, PREPAY_ACH_CONSENT_TEXT, PREPAY_CARD_CONSENT_TEXT, SAVE_ONLY_CONSENT_TEXT, latchConsentVersion } from '../../lib/paymentMethodConsentText';
import { FIRST_INVOICE_AT_CONFIRM_COPY } from '../../lib/paymentTiming';
import WalletCardSaveButton from '../billing/WalletCardSaveButton';

/**
 * Inline Auto Pay capture for the single-screen booking review (owner ask
 * 2026-07-12: book + opt into Auto Pay in ONE surface — less clicking, no
 * modal interrupt). Renders the Stripe Payment Element (wallets first —
 * Apple/Google Pay ride the card rails and most estimate opens are mobile)
 * plus the required consent checkbox, inside the review card.
 *
 * The PARENT owns the confirm gesture: it calls ref.confirmSetup() when the
 * customer taps the combined "Confirm booking & save card" CTA, then
 * proceeds to accept with the returned SetupIntent id — one tap, two
 * operations. This component only reports readiness ({ ready, agreed })
 * upward so the CTA can gate itself.
 *
 * Consent presentation (owner-approved 2026-07-12): a bold one-line
 * authorization summary labels the checkbox, with the FULL locked v9
 * consent text one tap away in an expander. The server still snapshots the
 * canonical v9 text — the summary never replaces the authorization of
 * record, it makes it readable at the moment of decision.
 */
// Failure copy per tender (bank vs card) for the confirm flow.
const CARD_FAIL_COPY = {
  saveFailed: 'We could not save that card. Try another card.',
  notSaved: 'That card could not be saved. Try again in a moment.',
  threw: 'We could not save that card. Try again.',
};
const BANK_FAIL_COPY = {
  saveFailed: 'We could not save that bank account. Try a card instead.',
  notSaved: 'That bank account could not be verified instantly. Use a card to finish booking.',
  threw: 'We could not save that bank account. Try again or use a card.',
};

const NAVY = '#04395E';

function buildInlineAppearance(website, glassActive) {
  if (website) return { theme: 'stripe', variables: { borderRadius: '10px', colorPrimary: '#009cde', colorText: '#1b2c5b', colorBackground: '#ffffff', fontFamily: 'Inter, system-ui, sans-serif' } };
  if (glassActive) return { theme: 'stripe', variables: { borderRadius: '12px', colorPrimary: '#0A7EC2', colorText: NAVY, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' } };
  return { theme: 'stripe', variables: { borderRadius: '8px' } };
}

function lockPaymentElement(paymentElementRef, readOnly) {
  try { paymentElementRef.current?.update?.({ readOnly }); } catch { /* element gone */ }
}

async function runBeforeInlineWalletConfirm(onBeforeWalletConfirm) {
  if (typeof onBeforeWalletConfirm === 'function' && (await onBeforeWalletConfirm()) === false) return false;
  latchConsentVersion();
  return true;
}

function handleInlineWalletConfirmingChange({ active, paymentElementRef, savedIdRef, setWalletCtx, onWalletBusyChange }) {
  setWalletCtx((prev) => ({ ...prev, busy: active }));
  if (!savedIdRef.current) lockPaymentElement(paymentElementRef, active);
  if (typeof onWalletBusyChange === 'function') onWalletBusyChange(active);
}

async function finishInlineWalletSave({ setupIntent, tender, methodTypeRef, savedIdRef, paymentElementRef, setError, onWalletSaved, setWalletCtx }) {
  methodTypeRef.current = tender;
  savedIdRef.current = setupIntent.id;
  lockPaymentElement(paymentElementRef, true);
  setError(null);
  setWalletCtx((prev) => ({ ...prev, savedId: setupIntent.id }));
  if (typeof onWalletSaved === 'function') await onWalletSaved(setupIntent);
}

// Stripe's form: bank first (owner 2026-11-01). The name and email we already
// hold are filled in, so a bank customer does not type them again (owner
// 2026-12-31). They stay editable, and a card ignores the ones it does not ask for.
function paymentElementOptions({ hideWallets, billingDetails }) {
  const known = Object.fromEntries(Object.entries(billingDetails || {})
    .filter(([key, value]) => ['name', 'email'].includes(key) && typeof value === 'string' && value.trim()));
  return {
    paymentMethodOrder: ['us_bank_account', 'card'],
    ...(hideWallets ? { wallets: { applePay: 'never', googlePay: 'never' } } : {}),
    ...(Object.keys(known).length ? { defaultValues: { billingDetails: known } } : {}),
  };
}

// Saves a linked bank as soon as the authorization box is ticked (owner
// 2026-12-31), so a reload shows "already saved" instead of a second bank
// login. Nothing is booked, enrolled or charged until Confirm. The short wait
// lets a customer finish editing their name or email. One try: after a
// failure the customer changes the form or taps Confirm, never a loop.
const BANK_SAVE_WAIT_MS = 800;
function useBankAutoSave({ enabled, elements, agreed, blocked, savedIntentId, onBusyChange, onSaved }) {
  const handleRef = useRef(null);
  const [edit, setEdit] = useState({ linked: false });
  const triedRef = useRef(false);
  const callbacks = useRef({});
  callbacks.current = { onBusyChange, onSaved };
  useEffect(() => {
    setEdit({ linked: false });
    triedRef.current = false;
    const element = elements?.getElement?.('payment');
    if (!element) return undefined;
    const onChange = (event) => {
      const linked = event?.value?.type === 'us_bank_account' && event?.complete === true;
      if (!linked) triedRef.current = false;
      setEdit({ linked });
    };
    element.on('change', onChange);
    return () => element.off?.('change', onChange);
  }, [elements]);
  const due = enabled && edit.linked && agreed && !blocked && !savedIntentId;
  useEffect(() => {
    if (!due || triedRef.current) return undefined;
    const timer = setTimeout(async () => {
      triedRef.current = true;
      // Taken before the busy flip: the handle refuses while a save is running.
      const { confirmSetup } = handleRef.current;
      callbacks.current.onBusyChange(true);
      try {
        const result = await confirmSetup();
        if (result.ok) await callbacks.current.onSaved({ id: result.setupIntentId });
      } finally {
        callbacks.current.onBusyChange(false);
      }
    }, BANK_SAVE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [due, edit]);
  return { bankLinked: edit.linked, handleRef };
}

function SavedMethodBanner({ replay, savedNow, bank, savedFor, bankLinked, agreed, bankLinkedNote }) {
  if (savedNow) {
    return (
      <div role="status" data-testid="wallet-card-saved-banner" style={{ fontSize: 14, color: '#16794F', fontWeight: 600, marginTop: 14 }}>
        {bank ? 'Bank account saved — confirm below to finish.' : 'Card saved with your digital wallet — confirm below to finish.'}
      </div>
    );
  }
  // The page passes the words (`bankLinkedNote`): each page has its own final button.
  if (bankLinkedNote && bankLinked && !agreed && !replay) {
    return <div role="status" style={{ fontSize: 16, color: NAVY, fontWeight: 600, marginTop: 14 }}>{bankLinkedNote}</div>;
  }
  if (!replay) return null;
  return (
    <div style={{ fontSize: 14, color: NAVY, fontWeight: 600, marginTop: 14 }}>
      {`Your ${bank ? 'bank account' : 'card'} is already saved for ${savedFor}.`}
    </div>
  );
}

// The words that do not depend on the plan or the visit, by what the card is saved for and the tender picked.
// saveOnly (the card screen's save-only page, owner 2026-12-29): the card is kept and nothing is charged automatically.
const FIXED_WORDS = {
  saveOnly: {
    card: {
      heading: 'Nothing charged today',
      body: 'We ask before we charge this card.',
      agree: 'I agree to Waves saving this card for future services. Remove it anytime.',
      terms: SAVE_ONLY_CONSENT_TEXT,
    },
  },
  prepay: {
    card: {
      heading: 'Annual prepay — your card pays for the year',
      body: 'When you confirm, we show your exact 12-month total — including any card surcharge — and charge this card.',
      agree: 'I authorize Waves to save this card and charge my 12-month annual prepay total now — at the exact total shown before I confirm — and future invoices as agreed. Cancel anytime.',
      terms: PREPAY_CARD_CONSENT_TEXT,
    },
    bank: {
      heading: 'Annual prepay — your bank account pays for the year',
      body: 'When you confirm, we show your exact 12-month total and debit this bank account. Bank transfers have no added card surcharge.',
      agree: 'I authorize Waves to save this bank account and debit my 12-month annual prepay total now — at the exact total shown before I confirm — and future invoices as agreed. Cancel anytime.',
      terms: PREPAY_ACH_CONSENT_TEXT,
    },
  },
  prepayAfterVisit: {
    card: {
      heading: 'Annual prepay — your card pays for the year',
      body: 'Nothing is charged today. We show your exact 12-month total — including any card surcharge — before you confirm, and charge this card after your first visit.',
      agree: 'I authorize Waves to save this card and charge my 12-month annual prepay total after my first visit — at the exact total shown before I confirm, or less if account credit applies — and future invoices as agreed. Cancel anytime.',
      terms: AFTER_VISIT_PREPAY_CARD_CONSENT_TEXT,
    },
    bank: {
      heading: 'Annual prepay — your bank account pays for the year',
      body: 'Nothing is charged today. We show your exact 12-month total before you confirm, and debit it from this bank account after your first visit. Bank transfers have no added card surcharge.',
      agree: 'I authorize Waves to save this bank account and debit my 12-month annual prepay total after my first visit — at the exact total shown before I confirm, or less if account credit applies — and future invoices as agreed. Cancel anytime.',
      terms: AFTER_VISIT_PREPAY_ACH_CONSENT_TEXT,
    },
  },
};
function fixedWords({ saveOnly, prepay, prepayAfterVisit, bank }) {
  const tender = bank ? 'bank' : 'card';
  if (saveOnly) return FIXED_WORDS.saveOnly.card;
  if (!prepay) return null;
  return FIXED_WORDS[prepayAfterVisit ? 'prepayAfterVisit' : 'prepay'][tender];
}

const InlineAutoPayCapture = forwardRef(function InlineAutoPayCapture(
  // prepay (GATE_PREPAY_CARD_AND_CHARGE): the accept charges the 12-month
  // prepay total on this card immediately after booking — the heading, the
  // checkbox summary, and the full-terms text must all say so (the base
  // Auto Pay copy's "nothing charged today" would contradict the charge).
  // The exact surcharged total is quoted in a separate confirm step before
  // any charge (PREPAY_CHARGE_QUOTE).
  // onReplace(setupIntentId) → Promise<boolean>: "Use a different payment
  // method" after a capture already succeeded — the parent retires the
  // saved intent and remounts this capture (keyed) on a fresh one.
  // prepayAfterVisit (GATE_PAF_PREPAY, server /data recurringCardPolicy
  // .prepayAfterFirstVisit): the annual prepay is charged AFTER the first
  // visit, not at approval — the heading, summary and terms say so and the
  // consent is the after_visit_prepay variant.
  // afterVisitSetup (GATE_PAF_SETUP_FEE): the monthly-tier setup fee is billed
  // WITH the first visit, so the heading/summary/terms name that and the card
  // consent is the after_visit_card variant the accept records.
  // afterVisit (GATE_PAF_EXISTING_CUSTOMERS, server /data recurringCardPolicy
  // .afterVisitConsent): an existing customer on the pay-after-first-visit
  // card rail — the full terms rendered here are the after_visit_card (v12)
  // authorization, the same variant the accept records. Card only: a bank
  // method has no bank-specific variant copy (base ACH text covers it).
  // paused (server /data recurringCardPolicy.afterVisitPaused): the customer's
  // Auto Pay is paused — the card is kept on file but never charged
  // automatically, so the copy says a pay link follows each service.
  // autopayOff (server /data recurringCardPolicy.afterVisitAutopayOff): the
  // customer explicitly turned Auto Pay off — same held shape as paused (card
  // kept, never enrolled or charged, pay link after each service), neutral copy.
  // firstInvoiceNow: this selection's first invoice goes out WHEN THE
  // CUSTOMER CONFIRMS (setup-only, or the accept answered PAYMENT_TIMING_REFRESH
  // afterVisitDeferred:false) — the copy says so instead of implying every
  // bill follows a service.
  // savedFor: what the replayed saved method is "already saved for" —
  // "this plan" (estimate accept, default), "this visit" (one-time secure
  // appointment), "Auto Pay" (standalone link). Copy only.
  // hideWallets: hand-off mode (Book at the Table) — the owner's phone is in the
  // customer's hand, so Apple Pay and Google Pay (his own wallet) are never offered.
  { intent, loadStripeSdk, glassActive = false, website = false, bodyColor = '#3E5B73', borderColor = 'rgba(4,57,94,0.18)', busy = false, onStateChange, onReplace, saveOnly, prepay, prepayAfterVisit, savedFor = 'this plan', bankLinkedNote, autoSaveBank, walletBooks, billingDetails, afterVisit = false, paused = false, autopayOff = false, firstInvoiceNow = false, afterVisitSetup = false, hideWallets, walletBlocked, onBeforeWalletConfirm, onWalletSaved, onWalletBusyChange },
  ref,
) {
  const held = paused || autopayOff;
  const mountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  // The mounted Payment Element — locked read-only while a confirm is in
  // flight so the tender cannot change under the consent that was ticked
  // (Codex #3723 r2 P1).
  const paymentElementRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [walletCtx, setWalletCtx] = useState({ stripe: null, elements: null, savedId: null, busy: false });
  const walletSavedIdRef = useRef(null);
  // Tender the customer picked inside the Payment Element ('card' or
  // 'us_bank_account'). A bank tab only exists when the intent was minted
  // card_or_bank (GATE_ACCEPT_ACH_CAPTURE); the consent copy and the
  // surcharge line follow the selection so the recorded ACH authorization
  // matches what was on screen.
  // A succeeded REPLAY (the mint returned an intent that already holds a
  // method) initializes to that captured tender — the customer never
  // re-enters it, so the rendered authorization must match what Stripe
  // holds, not a card default (Codex #3723 r1 P1).
  //
  // Bank first (owner 2026-11-01): the Payment Element lists US bank account
  // first whenever the intent offers it, so a fresh (non-replay) capture
  // STARTS on bank — the heading, body copy, consent text and the tender the
  // parent is told about must match the first tab at mount, without waiting
  // for Stripe to fire a 'change' event. `bankOffered` is computed here, ahead
  // of the state it seeds.
  const bankOffered = Array.isArray(intent?.paymentMethodTypes) && intent.paymentMethodTypes.includes('us_bank_account');
  const [methodType, setMethodType] = useState(intent?.capturedMethodType || (bankOffered ? 'us_bank_account' : 'card'));
  // A succeeded REPLAY renders as a saved-method panel — no Payment Element
  // is mounted on the finished intent (there is nothing to enter), and the
  // customer can continue with it or replace it. Before this, a re-tap on
  // the element was a dead end (customer report 2026-09-08: a credit card
  // saved, then no way to switch to a bank account).
  // Only when the caller also names the intent (the confirm returns that id
  // without touching Stripe); a caller that omits it keeps the element path.
  const replay = !!intent?.capturedMethodType && !!intent?.setupIntentId;
  // Stale replay: the element's own retrieve found the intent succeeded but
  // this intent object predates it (no capturedMethodType) — the consent on
  // screen may not match the saved tender, so only replacement is offered.
  const [staleReplay, setStaleReplay] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const bank = methodType === 'us_bank_account';
  const words = fixedWords({ saveOnly, prepay, prepayAfterVisit, bank });
  // Refs mirror the two values the confirm gesture must judge SYNCHRONOUSLY
  // (pre-push Codex P1): a tender switch clears consent inside the change
  // handler itself — never only in a post-render effect — so a click landing
  // right after the switch cannot confirm under a stale tick.
  const methodTypeRef = useRef(methodType);
  const agreedRef = useRef(false);
  const setAgreedSync = (v) => { agreedRef.current = v; setAgreed(v); };
  // The checkbox assents to the RENDERED authorization — if the variant
  // changes (per-application Auto Pay ↔ immediate annual prepay charge, or
  // base ↔ setup fee billed with the first visit), the prior check must not
  // carry over (Codex r5 P1).
  useEffect(() => { agreedRef.current = false; setAgreed(false); }, [prepay, prepayAfterVisit, afterVisitSetup]);
  const [termsOpen, setTermsOpen] = useState(false);
  const [error, setError] = useState(null);
  // Stripe.js failed to load/mount: reported upward so the parent can drop
  // the inline capture and fall back to the modal path — otherwise the
  // combined CTA stays disabled forever with no reachable retry
  // (Codex #2681 r1 P2).
  const [loadFailed, setLoadFailed] = useState(false);

  // Emit only when the VALUES change (Codex #2681 r2 P1): keying the emit on
  // onStateChange identity alone re-fired with a fresh object every time an
  // unmemoized parent handler was re-created, and the parent setState from
  // that emit re-rendered the parent — a loop to max update depth. The ref
  // makes the emit value-gated regardless of the parent handler's identity.
  const lastEmitRef = useRef({});
  useEffect(() => {
    const next = { ready: ready && !walletCtx.busy, agreed, loadFailed, methodType, saving: walletCtx.busy, savedNow: Boolean(walletCtx.savedId) };
    if (Object.keys(next).every((key) => lastEmitRef.current[key] === next[key])) return;
    lastEmitRef.current = next;
    onStateChange?.({ ...next });
  }, [ready, walletCtx.busy, walletCtx.savedId, agreed, loadFailed, methodType, onStateChange]);

  // Keyed on the intent's VALUES, never the object's identity: a parent that
  // passes an inline `{clientSecret, publishableKey}` literal re-creates the
  // prop every render, and SecureAppointmentPage re-renders between typing
  // and confirm (capture-state emits, the busy flip inside handleSave). An
  // identity-keyed effect re-ran on each of those renders and mounted a
  // fresh EMPTY Payment Element over the one the customer had filled in, so
  // confirmSetup validated the empty element and every save failed with
  // "Your card number is incomplete" (customer report 2026-07-29 — zero
  // secure-card links had ever completed).
  const clientSecret = intent?.clientSecret || null;
  const publishableKey = intent?.publishableKey || null;
  useEffect(() => {
    let cancelled = false;
    walletSavedIdRef.current = null;
    setWalletCtx({ stripe: null, elements: null, savedId: null, busy: false });
    if (!clientSecret || !publishableKey) return undefined;
    if (replay) {
      setReady(true);
      return undefined;
    }
    loadStripeSdk().then((StripeCtor) => {
      if (cancelled || !mountRef.current) return;
      const stripe = StripeCtor(publishableKey);
      const elements = stripe.elements({ clientSecret, appearance: buildInlineAppearance(website, glassActive) });
      // Bank first (owner 2026-11-01); a card-only intent has no bank tab, so
      // the order simply resolves to card.
      const paymentElement = elements.create('payment', paymentElementOptions({ hideWallets, billingDetails }));
      paymentElement.mount(mountRef.current);
      paymentElement.on('ready', () => { if (!cancelled) setReady(true); });
      paymentElement.on('change', (event) => {
        if (cancelled) return;
        const next = event?.value?.type || 'card';
        if (next !== methodTypeRef.current) {
          methodTypeRef.current = next;
          setAgreedSync(false);
          setMethodType(next);
        }
      });
      stripeRef.current = stripe;
      elementsRef.current = elements;
      paymentElementRef.current = paymentElement;
      setWalletCtx({ stripe, elements, savedId: null, busy: false });
    }).catch(() => {
      if (!cancelled) {
        setError('Could not load the secure card form. Check your connection and try again.');
        setLoadFailed(true);
      }
    });
    return () => { cancelled = true; };
  }, [clientSecret, publishableKey, loadStripeSdk, glassActive, website, replay, hideWallets]);

  const handleReplace = async () => {
    const replaceId = walletCtx.savedId || intent?.setupIntentId;
    if (!onReplace || !replaceId) return;
    setReplacing(true);
    setError(null);
    // The parent remounts this capture (keyed on the new intent) on
    // success; only the failure path returns here.
    if (!(await onReplace(replaceId))) {
      setReplacing(false);
      setError('We could not switch your payment method. Please refresh this page and try again.');
    }
  };

  // Tender-specific failure copy picked once per render, so confirmSetup
  // decides only the flow (GitHub Codex #4144 r2 P2: complexity).
  const failCopy = bank ? BANK_FAIL_COPY : CARD_FAIL_COPY;
  const savedIntentId = replay ? intent.setupIntentId : walletCtx.savedId;
  const confirmBlocked = replacing || walletCtx.busy;
  const locked = busy || confirmBlocked;

  const finishSave = (tender) => (setupIntent) => finishInlineWalletSave({ setupIntent, tender, methodTypeRef, savedIdRef: walletSavedIdRef, paymentElementRef, setError, onWalletSaved, setWalletCtx });
  const handleSaveBusy = (active) => handleInlineWalletConfirmingChange({ active, paymentElementRef, savedIdRef: walletSavedIdRef, setWalletCtx, onWalletBusyChange });
  const { bankLinked, handleRef } = useBankAutoSave({ enabled: autoSaveBank, elements: walletCtx.elements, agreed, blocked: locked, savedIntentId, onBusyChange: handleSaveBusy, onSaved: finishSave('us_bank_account') });

  useImperativeHandle(ref, () => (handleRef.current = {
    // Not ready while a replacement or wallet confirm is in flight.
    isReady: () => ready && agreed && !confirmBlocked,
    /**
     * Confirm the SetupIntent with what the customer entered. Returns
     * { ok, setupIntentId } or { ok: false, error } — never throws into
     * the caller's confirm gesture. Mirrors RecurringCardModal's handler
     * including the succeeded-replay short-circuit.
     */
    async confirmSetup() {
      // The tender the consent on screen was rendered for (the parent attests it).
      const tenderNow = () => (methodTypeRef.current === 'us_bank_account' ? 'us_bank_account' : 'card');
      if (confirmBlocked) {
        return { ok: false, error: 'Switching your payment method — one moment.' };
      }
      // The consent must still be ticked for the tender on screen at the
      // moment of confirm — a tender switch re-arms it (see the effect
      // above), and this closure reads the live value.
      if (!agreedRef.current) {
        return { ok: false, error: 'Please check the authorization box to continue.' };
      }
      if (savedIntentId) {
        // Consent was ticked for the tender the server told us is saved (or
        // saved via Apple Pay / Google Pay on the Card tab); the accept gate
        // re-verifies the intent against Stripe regardless.
        return { ok: true, setupIntentId: savedIntentId, methodType: tenderNow() };
      }
      if (!stripeRef.current || !elementsRef.current) {
        return { ok: false, error: 'The secure card form is still loading — try again in a moment.' };
      }
      setError(null);
      // Lock the element for the whole confirm: the tender picked when the
      // box was ticked is the one that gets confirmed and consented.
      lockPaymentElement(paymentElementRef, true);
      const fail = (message) => { lockPaymentElement(paymentElementRef, false); setError(message); return { ok: false, error: message }; };
      try {
        const existing = await stripeRef.current.retrieveSetupIntent(intent.clientSecret);
        if (existing?.setupIntent?.status === 'succeeded') {
          // Bank-capable intent whose captured tender the mint did not
          // resolve: the consent on screen may not be the one Stripe
          // holds — fail closed; a refresh re-mints and the replay then
          // carries capturedMethodType.
          const replayedTypes = existing.setupIntent.payment_method_types || [];
          if (replayedTypes.includes('us_bank_account') && !intent?.capturedMethodType) {
            setStaleReplay(true);
            return fail('Your payment method was already saved. Choose "Use a different payment method" below, or refresh this page to continue.');
          }
          return { ok: true, setupIntentId: existing.setupIntent.id, methodType: tenderNow() };
        }
        // The consent text version this capture is authorized under, latched
        // for a redirect return (codex #5434 r2 P1).
        latchConsentVersion();
        const result = await stripeRef.current.confirmSetup({
          elements: elementsRef.current,
          confirmParams: { return_url: window.location.href },
          redirect: 'if_required',
        });
        if (result.error) {
          return fail(result.error.message || failCopy.saveFailed);
        }
        const si = result.setupIntent;
        if (si && si.status === 'succeeded') {
          return { ok: true, setupIntentId: si.id, methodType: tenderNow() };
        }
        // Instant-verified banks land 'succeeded' like cards; a bank that
        // could not instant-verify never gets here (Stripe surfaces the
        // error above) — no micro-deposit pending state exists at accept.
        return fail(failCopy.notSaved);
      } catch {
        return fail(failCopy.threw);
      }
    },
  }), [ready, agreed, intent, bank, confirmBlocked, savedIntentId]);


  return (
    <div style={{ marginTop: 20, paddingTop: 18, borderTop: `1px solid ${borderColor}`, textAlign: 'left' }}>
      <div style={{ fontSize: 15, fontWeight: 600, color: NAVY }}>
        {words
          ? words.heading
          // Tender-accurate (GitHub Codex #5481 r9 P2): a bank pick is not "a card".
          : (held ? `${bank ? 'Bank account' : 'Card'} on file — nothing charged today` : 'Auto Pay — nothing charged today')}
      </div>
      <div style={{ fontSize: 14, color: bodyColor, lineHeight: 1.5, marginTop: 4 }}>
        {words
          ? words.body
          : (held
            ? `${firstInvoiceNow ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : ''}${paused ? 'Your Auto Pay is paused, so we' : 'We'} keep this ${bankOffered ? 'payment method' : 'card'} on file and send you a pay link after each completed service.`
            : afterVisitSetup
            ? (bank
              ? 'After your first visit is completed, that visit and your one-time setup fee are debited from your bank account, then each completed service after that. Bank transfers have no added card surcharge.'
              : `After your first visit is completed, your ${bankOffered ? 'card or bank account' : 'card'} is charged for that visit and your one-time setup fee, then for each completed service after that.`)
            : (firstInvoiceNow ? `${FIRST_INVOICE_AT_CONFIRM_COPY} ` : '') + (bank
              ? 'After each completed service, that service’s amount is debited from your bank account automatically. Bank transfers have no added card surcharge.'
              : `After each completed service, your ${bankOffered ? 'card or bank account' : 'card'} is charged that service’s amount automatically.`))}
      </div>
      <label style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 14, padding: 14, border: '1px solid #c9d6e2', borderRadius: 12, cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={agreed}
          onChange={(e) => setAgreedSync(e.target.checked)}
          // Locked while confirmSetup is awaiting (Codex #2681 r3 P1): the
          // in-flight handler proceeds to /accept on the EARLIER click, so an
          // uncheck landing mid-await would record consent the checkbox no
          // longer shows.
          disabled={locked}
          style={{ margin: 0, width: 24, height: 24, flex: 'none' }}
        />
        <span style={{ fontSize: 14, color: NAVY, lineHeight: 1.5, fontWeight: 600 }}>
          {words
            ? words.agree
            // The recorded terms (base v11, shown under "View full terms")
            // authorize charging "as agreed", so the short label says so too
            // rather than promising a save-only authorization (GitHub Codex
            // #5481 r1 P3). Nothing is charged automatically while held.
            : (held
              ? (bank
                ? 'I authorize Waves to save this bank account on file and debit it for future invoices as agreed — cancel anytime.'
                : 'I authorize Waves to save this card on file and charge it for future invoices as agreed — cancel anytime.')
            : afterVisitSetup
              ? (bank
                ? 'I authorize Waves to debit this bank account after my first visit is completed (that visit plus my one-time setup fee) and after each completed service — cancel anytime.'
                : 'I authorize Waves to charge this card after my first visit is completed (that visit plus my one-time setup fee) and after each completed service — cancel anytime.')
              : (bank
                ? 'I authorize Waves to debit this bank account after each completed service — cancel anytime.'
                : 'I authorize Waves to charge this card after each completed service — cancel anytime.'))}
        </span>
      </label>
      <button
        type="button"
        data-website-terms=""
        aria-expanded={termsOpen}
        onClick={() => setTermsOpen((v) => !v)}
        style={{ background: 'none', border: 'none', padding: 0, marginTop: 8, fontSize: 14, color: NAVY, textDecoration: 'underline', cursor: 'pointer' }}
      >{termsOpen ? 'Hide full terms' : 'View full terms'}</button>
      {termsOpen ? (
        <div style={{ fontSize: 14, color: bodyColor, lineHeight: 1.5, marginTop: 8 }}>
          {words
            ? words.terms
            : (bank ? ACH_CONSENT_TEXT : ((afterVisit || afterVisitSetup) ? AFTER_VISIT_CARD_CONSENT_TEXT : CARD_CONSENT_TEXT))}
        </div>
      ) : null}
      <SavedMethodBanner replay={replay} savedNow={Boolean(walletCtx.savedId)} bank={bank} savedFor={savedFor} bankLinked={bankLinked} agreed={agreed} bankLinkedNote={bankLinkedNote} />
      <div style={{ marginTop: 14 }}>
        <WalletCardSaveButton books={walletBooks} consentHint="Check the authorization box above to use Apple Pay or Google Pay." enabled={Boolean(intent?.walletCardSave) && !savedIntentId} visible={!bank} hideWallets={hideWallets} agreed={agreed} blocked={walletBlocked} busy={locked} stripe={walletCtx.stripe} elements={walletCtx.elements} onBeforeConfirm={() => runBeforeInlineWalletConfirm(onBeforeWalletConfirm)} onConfirmingChange={handleSaveBusy} onSaved={finishSave('card')} onError={setError} />
        <div ref={mountRef} />
      </div>
      {(savedIntentId || staleReplay) && onReplace ? (
        <button type="button" onClick={handleReplace} disabled={locked}
          style={{ background: 'none', border: 'none', padding: 0, marginTop: 10, fontSize: 14, fontWeight: 600, color: NAVY, textDecoration: 'underline', cursor: 'pointer' }}
        >{replacing ? 'Switching…' : 'Use a different payment method'}</button>
      ) : null}
      <div style={{ fontSize: 14, color: bodyColor, marginTop: 10, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span aria-hidden="true">🔒</span>
        <span>{`Secured by Stripe — remove your ${bankOffered ? 'payment method' : 'card'} anytime in the Waves app.`}</span>
      </div>
      {error ? (
        <div role="alert" style={{ color: '#C8312F', fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
      ) : null}
    </div>
  );
});

export default InlineAutoPayCapture;
