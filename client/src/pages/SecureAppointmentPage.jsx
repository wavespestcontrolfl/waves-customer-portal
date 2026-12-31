/**
 * Public "secure your appointment" page — /secure/:token.
 *
 * Linked from the appointment-card-request funnel's one SMS (card-on-file
 * spec §3 Phase 5.2): bookings that didn't ride the estimate accept
 * (office-created, AI-booked, /book) save their card on file here. Nothing
 * is charged on this page — a SetupIntent saves the card, consent is the
 * authorization artifact, and charges happen at service completion through
 * the existing per-application path.
 *
 * Token-gated (no login), mirroring ReschedulePage's model: fetch
 * GET /api/public/secure-card/:token, render by state, confirm the Stripe
 * SetupIntent (InlineAutoPayCapture — wallets first, consent checkbox
 * gated), then POST /complete where the server live-verifies the intent
 * against Stripe before saving anything. A 3DS redirect returns here with
 * ?setup_intent=...&redirect_status=succeeded — completed on mount.
 *
 * Estimate terms (Book at the Table, GATE_IN_PERSON_CARD): when the office marked the
 * request, the payload carries `terms` (and `consumerNotice` for a termite estimate).
 * The customer ticks "I accept estimate {ref} and its terms", the page records it with
 * POST /accept-terms, and only then saves the card or shows the annual-prepay hand-off;
 * the server refuses both until it is recorded (409 terms_required). Same on the
 * customer's own phone and in hand-off mode.
 *
 * Hand-off mode: the Waves Admin app opens this page in a separate, isolated web view
 * for a customer at the table. The page enters it only with ?handoff=1 AND the app's
 * `wavesCustomer` message handler (lib/wavesCustomerHandoff). There it shows no contact
 * or outside links, never offers Apple Pay / Google Pay, and shows a QR code for
 * "Prepay the year" instead of a pay page. The app draws its own hand-back bar. Without
 * the bridge the page is unchanged.
 *
 * Tap to Pay (GATE_TAP_SAVE_CARD): in hand-off mode only, when the payload says
 * `tapSaveCard` AND the app answers `saveCard` to its capabilities ask, a "Tap your card on
 * this phone" button sits under the typed save. It rides the SAME consent checkbox, the same
 * consent text version, the fee number the page showed (`cancelFeeAmount`) and the same
 * sticky disclosure echo the typed save sends; the estimate terms are recorded first. The
 * app takes the tap and the server completes the request, so success re-pulls the payload.
  *
 * Styling follows the customer-facing brand idiom used by ReschedulePage
 * (WavesShell customer variant + warm surface palette + inline styles).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { COLORS, FONTS } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { WavesShell, CustomerColumn, PublicStateCard, BackToAccountButton } from '../components/brand';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import InlineAutoPayCapture from '../components/estimate/InlineAutoPayCapture';
import SecurePlanChoice from '../components/estimate/SecurePlanChoice';
import HandoffTermsBox from '../components/estimate/HandoffTermsBox';
import HandoffPrepayQr from '../components/estimate/HandoffPrepayQr';
import { askHandoffCapabilities, isHandoffMode, requestTapSave, SAVE_CARD_CAPABILITY, TERMS_CHANGED_MESSAGE } from '../lib/wavesCustomerHandoff';
import { fmtMoney } from '../lib/money';
import { loadStripeSdk } from '../lib/stripeLoader';
import { CONSENT_VERSION, SAVE_ONLY_CONSENT_VERSION, consentAttestation, CONSENT_VERSION_STALE_CODE, CONSENT_VERSION_STALE_MESSAGE } from '../lib/paymentMethodConsentText';
import {
  WAVES_SUPPORT_PHONE_TEL,
  WAVES_SUPPORT_SMS_TEL,
} from '../constants/business';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const secureCardUrl = (tok, suffix = '') => `${API_BASE}/public/secure-card/${encodeURIComponent(tok || '')}${suffix}`;
// The page payload MINTS the SetupIntent this page will confirm, so the GET
// attests the saved-payment-method consent text version this bundle renders
// beside the capture checkbox (codex #5434 r1 P1); the server stamps it on
// the intent and refuses a stale one with 409 CONSENT_VERSION_STALE.
const PAGE_URL = (token) => `${secureCardUrl(token)}?consentTextVersion=${encodeURIComponent(CONSENT_VERSION)}&saveOnlyConsentTextVersion=${encodeURIComponent(SAVE_ONLY_CONSENT_VERSION)}`;

// A customer's own link (no visit): Auto Pay, or the save-only page (owner 2026-12-29).
const AUTO_PAY_COPY = {
  title: (name) => (name ? `${name}, set up Auto Pay` : 'Set up Auto Pay'),
  intro: (bankOffered) => `Save a ${bankOffered ? 'card or bank account' : 'card'} and each completed service is paid automatically. Nothing is charged today.`,
  save: (bank) => (bank ? 'Save bank account & turn on Auto Pay' : 'Save card & turn on Auto Pay'),
  savedFor: 'Auto Pay',
  saving: 'Your payment method was received and Auto Pay is being turned on. Refresh this page in a moment to confirm.',
  saved: 'Auto Pay is set up. Nothing was charged today — after each completed service, that service’s amount is charged to your saved payment method automatically. You can change or remove it anytime in the Waves app.',
  closed: 'This Auto Pay setup link has expired or Auto Pay is already set up. Text or call us for a fresh link — we’re happy to help.',
};
const SAVE_ONLY_COPY = {
  // Card only: there is no other payment method to switch to.
  capture: { saveOnly: true, onReplace: undefined },
  title: (name) => (name ? `${name}, save a card` : 'Save a card'),
  intro: () => 'Save a card for future services. Nothing is charged today.',
  save: () => 'Save card',
  savedFor: 'future services',
  saving: 'Your card is being saved. Refresh this page in a moment to confirm.',
  saved: 'Your card is saved. Nothing was charged today. You can remove it anytime in the Waves app.',
  closed: 'This link has expired. Text or call us for a fresh link — we’re happy to help.',
};

const FONT_BODY = "'Inter', system-ui, sans-serif";
const S = {
  surface: '#FFFFFF',
  page: '#FAF8F3',
  border: '#E7E2D7',
  text: '#04395E',
  body: '#3F4A65',
  muted: CUSTOMER_SURFACE.muted,
};

const PRIMARY_CTA = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '100%',
  minHeight: 48,
  padding: '0 20px',
  background: COLORS.glassNavy,
  color: COLORS.white,
  border: `1px solid ${COLORS.glassNavy}`,
  borderRadius: 8,
  fontFamily: FONTS.ui,
  fontWeight: 700,
  fontSize: 16,
  cursor: 'pointer',
  textDecoration: 'none',
};

function Shell({ children, locked = false }) {
  return (
    <WavesShell variant="customer" topBar="solid" locked={locked}>
      <CustomerColumn column="flow" style={{ fontFamily: FONT_BODY, color: S.text }}>
        {children}
      </CustomerColumn>
    </WavesShell>
  );
}

function Card({ children, style, ...rest }) {
  return (
    <div data-glass="card" {...rest} style={{ background: S.surface, border: `1px solid ${S.border}`, borderRadius: 12, padding: 24, marginBottom: 16, ...style }}>
      {children}
    </div>
  );
}

function ContactRow() {
  return (
    <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
      <a href={WAVES_SUPPORT_SMS_TEL} data-glass-accent="" style={{ ...PRIMARY_CTA, flex: 1 }}>Text Waves</a>
      <a href={WAVES_SUPPORT_PHONE_TEL} data-glass="chip" style={{ ...PRIMARY_CTA, background: S.surface, color: COLORS.glassNavy, border: `1px solid ${S.border}`, flex: 1 }}>Call Waves</a>
    </div>
  );
}

function VisitSummary({ data }) {
  // GATE_DAY_ONLY_PROMISE: the customer was told only the day, so the server sends no hour (windowDisplay null).
  const parts = [data.serviceType, data.dateDisplay, data.windowDisplay || (data.day_only ? data.arrival_note : null)].filter(Boolean);
  if (!parts.length) return null;
  return (
    <div data-glass="soft" style={{ background: '#F8FCFE', border: '1px solid #CFE7F5', borderRadius: 8, padding: '12px 14px', marginTop: 12, fontSize: 16, color: S.text, fontWeight: 600 }}>
      {parts.join(' · ')}
    </div>
  );
}

export default function SecureAppointmentPage() {
  const { token } = useParams();
  useNoIndexMeta();
  usePageTitle('Secure Your Appointment | Waves Pest Control');
  return <SecureAppointmentPageInner key={token} token={token} />;
}

async function confirmSecureCapture({ recordTerms, captureRef, setError }) {
  if (!(await recordTerms())) return null;
  const confirmed = await captureRef.current?.confirmSetup();
  if (!confirmed?.ok) {
    setError(confirmed?.error || 'That card could not be saved. Try again.');
    return null;
  }
  return confirmed.setupIntentId;
}

function SecureAppointmentPageInner({ token }) {
  const [searchParams, setSearchParams] = useSearchParams();
  useGlassSurface(true);

  const [state, setState] = useState('loading'); // loading | notfound | closed | unavailable | ready | secured | prepay_selected
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [captureState, setCaptureState] = useState({ ready: false, agreed: false, loadFailed: false });
  const captureRef = useRef(null);
  // Hand-off mode (see the header): decided once, from the URL and the app's bridge.
  const [handoffMode] = useState(() => isHandoffMode(searchParams.toString()));
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [termsRecorded, setTermsRecorded] = useState(false);
  const [prepayQr, setPrepayQr] = useState(false);
  const [termsChanged, setTermsChanged] = useState(false);
  // Tap to Pay: the app's answer to its capabilities ask (asked once, below), and whether a
  // tap is waiting on the app right now.
  const [appCapabilities, setAppCapabilities] = useState([]);
  const [tapBusy, setTapBusy] = useState(false);
  // Plan-choice lane (payload carries planContext only while the gate is
  // on). selectedPlan mirrors the server's recorded choice; per-application
  // must be picked before the card form appears on plan-bearing pages.
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [planBusy, setPlanBusy] = useState(false);
  // Latches the disclosure version carried by the payload THIS tab rendered
  // (latched, not live: a post-secure refresh nulls the note, but the
  // consent echo must reflect what was shown when the customer agreed).
  // Mirrored into sessionStorage because a 3DS confirmSetup is a FULL-PAGE
  // redirect: the component remounts on return and calls /complete before
  // any payload fetch, so an in-memory ref alone would echo nothing and
  // permanently stamp a 3DS customer's consent non-sticky. Same-tab only by
  // design — a different tab/browser has no proof of what THIS tab showed.
  const stickyVersionRef = useRef(null);
  useEffect(() => {
    if (data?.stickyDisclosureVersion) {
      stickyVersionRef.current = data.stickyDisclosureVersion;
      try { sessionStorage.setItem(`waves-sdv-${token}`, data.stickyDisclosureVersion); } catch { /* storage unavailable — ref still covers the no-redirect path */ }
    } else if (data?.state === 'ready') {
      // A READY payload WITHOUT the version means this tab now renders copy
      // with no sticky sentence (old worker mid-deploy, or fee off) — the
      // stale attestation must not outlive the render it described.
      stickyVersionRef.current = null;
      try { sessionStorage.removeItem(`waves-sdv-${token}`); } catch { /* ignore */ }
    }
  }, [data, token]);

  // Ask the app what it can do once, and only when the server says the tap save is on.
  const tapSaveOn = handoffMode && data?.tapSaveCard === true;
  const askedCapabilitiesRef = useRef(false);
  useEffect(() => {
    if (!tapSaveOn || askedCapabilitiesRef.current) return;
    askedCapabilitiesRef.current = true;
    askHandoffCapabilities().then(setAppCapabilities);
  }, [tapSaveOn]);

  // Re-pull the page payload (plan availability can change under us — the
  // office edits the visit, a term appears). Server truth wins.
  const refresh = useCallback(async () => {
    try {
      const res = await fetch(PAGE_URL(token));
      if (res.status === 404) { setState('notfound'); return; }
      if (!res.ok) throw new Error('load_failed');
      const payload = await res.json();
      setData(payload);
      setSelectedPlan(payload.planContext?.selected || null);
      setState(payload.state === 'ready' ? 'ready' : payload.state);
    } catch {
      setState('unavailable');
    }
  }, [token]);

  // The retry on the unavailable card must not fan out. `refresh` leaves the
  // state at `unavailable` for the whole fetch, so the button stays live and
  // repeated taps start concurrent GETs -- and an older one failing after a
  // newer one succeeded would call setState('unavailable') and replace the
  // loaded page with the error card again. One in flight at a time.
  const retryingRef = useRef(false);
  const retryLoad = useCallback(async () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    try {
      await refresh();
    } finally {
      retryingRef.current = false;
    }
  }, [refresh]);

  // Post-capture refresh with a SECURED fallback (Codex #3153 r21): once
  // the server confirmed completion, the save IS done — a transient
  // refetch failure must render the secured state, never an error message
  // or the card form again.
  // fallback: the state to render when the refetch fails. 'secured' once
  // the server CONFIRMED completion; 'saving' when completion is merely in
  // progress on a standalone link (the tail can still revert — never claim
  // success the server has not; GH Codex #3726 r5 P2).
  const refreshOrSecured = useCallback(async (fallback = 'secured') => {
    try {
      const res = await fetch(PAGE_URL(token));
      if (res.ok) {
        const payload = await res.json();
        setData(payload);
        setSelectedPlan(payload.planContext?.selected || null);
        setState(payload.state === 'ready' ? 'ready' : payload.state);
        return;
      }
    } catch { /* fall through to the fallback */ }
    // Suppress term-specific copy in the fallback (Codex #3153 r21 P2):
    // the pre-completion note may be stale (a concurrent tab can have
    // monotonically lowered/cleared the frozen terms) — secured posture
    // without quoting terms we could not refresh.
    setData((d) => (d ? { ...d, cancelFeeNote: null } : d));
    setState(fallback);
  }, [token]);

  // The disclosure version THIS tab's render carried — the server stamps
  // the sticky-window consent marker from it, so it must come from the
  // page state the customer actually saw, never a constant. sessionStorage
  // fallback covers the 3DS redirect return, where the remounted component
  // completes before any payload fetch. Also the retry predicate for
  // completion_in_progress (Codex #3342 r10 P1): a pending echo is worth
  // waiting out the webhook's claim for; no echo → nothing to record, so
  // the secured render should not be delayed.
  const pendingStickyEcho = useCallback(() => {
    let sdv = stickyVersionRef.current;
    if (!sdv) { try { sdv = sessionStorage.getItem(`waves-sdv-${token}`) || null; } catch { sdv = null; } }
    return sdv;
  }, [token]);

  const complete = useCallback(async (setupIntentId) => {
    const sdv = pendingStickyEcho();
    const res = await fetch(`${secureCardUrl(token)}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // …plus the saved-payment-method consent text version this bundle
      // rendered beside the capture checkbox (codex #5434 r1 P1): the
      // server refuses a stale one before any save (refresh prompt below).
      body: JSON.stringify({ setupIntentId, stickyDisclosureVersion: sdv || undefined, ...consentAttestation() }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const err = new Error(body.error || 'complete_failed');
      err.code = body.code || null;
      throw err;
    }
    return res.json();
  }, [token, pendingStickyEcho]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // 3DS redirect return: Stripe appends ?setup_intent=... — finish the
        // capture first so the page-data fetch below renders "secured".
        const redirectIntent = searchParams.get('setup_intent');
        if (redirectIntent && searchParams.get('redirect_status') === 'succeeded') {
          // Errors (including completion_in_progress when the webhook beat
          // us to the claim) fall through to the page-data fetch below —
          // the GET renders completing/completed rows as secured, so the
          // redirect race can never re-show the card form mid-save.
          // The params are stripped ONLY on success (Codex #3342 pre-push
          // r8 P1): /complete is the sole writer of the webhook-first
          // consent echo, and it is idempotent — keeping the params on a
          // failed POST means a reload retries the recording instead of
          // silently losing the disclosed sticky window. The retryable
          // consent_echo_failed NACK is retried IN PAGE (pre-push r9 P1):
          // the page renders secured either way (the card IS saved), so a
          // customer has no reason to reload — waiting for one would make
          // the kept params decorative. If the retries exhaust, the
          // server's refresh instruction surfaces on the secured card.
          // completion_in_progress is retried the same way WHEN an echo is
          // pending (Codex #3342 r10 P1): the webhook holding the claim
          // completes without a disclosure echo and stamps non-sticky, so
          // breaking out here would silently keep the reschedule-then-
          // cancel dodge for a customer who attested — retry until the row
          // exits 'completing' and /complete records the echo on the
          // completed row idempotently. No pending echo → the old
          // fall-through is right (nothing to record; the GET renders
          // completing rows as secured).
          const retryable = (code) => code === 'consent_echo_failed'
            || (code === 'completion_in_progress' && !!pendingStickyEcho());
          let completed = false;
          for (let attempt = 0; attempt < 3 && !completed && !cancelled; attempt += 1) {
            try {
              await complete(redirectIntent);
              completed = true;
            } catch (err) {
              if (!retryable(err?.code)) break; // other errors: fall through to page state
              if (attempt === 2) {
                // The kept params make a reload retry the idempotent
                // /complete, so the exhaustion notice must instruct one —
                // the completion_in_progress server copy doesn't.
                if (!cancelled) {
                  setError(err?.code === 'completion_in_progress'
                    ? 'Your card is saved — please refresh this page in a moment.'
                    : (err.message || 'Your card is saved — please refresh this page.'));
                }
                break;
              }
              await new Promise((resolve) => { setTimeout(resolve, 1500 * (attempt + 1)); });
            }
          }
          if (!cancelled && completed) {
            const cleaned = new URLSearchParams(searchParams);
            ['setup_intent', 'setup_intent_client_secret', 'redirect_status'].forEach((k) => cleaned.delete(k));
            setSearchParams(cleaned, { replace: true });
          }
        }
        const res = await fetch(PAGE_URL(token));
        if (cancelled) return;
        if (res.status === 404) { setState('notfound'); return; }
        if (res.status === 409) {
          // The consent text changed under this bundle: a fresh load renders
          // (and mints under) the current text.
          const stale = await res.json().catch(() => ({}));
          if (stale.code === CONSENT_VERSION_STALE_CODE) { setState('stale_bundle'); return; }
        }
        if (!res.ok) throw new Error('load_failed');
        const payload = await res.json();
        if (cancelled) return;
        setData(payload);
        setSelectedPlan(payload.planContext?.selected || null);
        setState(payload.state === 'ready' ? 'ready' : payload.state);
      } catch {
        if (!cancelled) setState('unavailable');
      }
    })();
    return () => { cancelled = true; };
    // Deliberately keyed on token alone: the redirect-return branch reads
    // searchParams once on mount; re-running on param cleanup would refetch.
  }, [token]);

  // "Use a different payment method" after a capture already succeeded on
  // this link (same shape as EstimateViewPage.handleReplacePaymentMethod,
  // PR #4144): the server mints the replacement, retires the saved intent in
  // Stripe, and returns the fresh capture slice; setting it into `data`
  // remounts the capture (keyed on clientSecret) with the element path. A
  // synchronous latch keeps a second tap — or a save — from riding the
  // intent being retired. Returns false on any failure; the capture shows
  // its own retry copy and the saved method stays usable.
  const replacingRef = useRef(false);
  const handleReplace = useCallback(async (setupIntentId) => {
    if (!setupIntentId || replacingRef.current || busy) return false;
    replacingRef.current = true;
    setError(null);
    try {
      const res = await fetch(`${secureCardUrl(token)}/replace-intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The replacement is a fresh mint: attest the consent text version
        // this bundle renders (codex #5434 r1 P1).
        body: JSON.stringify({ setupIntentId, ...consentAttestation() }),
      });
      if (res.status === 404) { setState('notfound'); return false; }
      const body = await res.json().catch(() => ({}));
      if (res.status === 409 && body.code === CONSENT_VERSION_STALE_CODE) {
        setError(body.error || CONSENT_VERSION_STALE_MESSAGE);
        return false;
      }
      if (res.status === 409) {
        // request_closed / no_longer_needed: completed, closed, expired, or
        // the visit no longer needs a card under us (nothing was retired) —
        // render the row's true state.
        await refresh();
        return false;
      }
      if (!res.ok || !body?.clientSecret) return false;
      setData((d) => (d ? {
        ...d,
        clientSecret: body.clientSecret,
        setupIntentId: body.setupIntentId,
        paymentMethodTypes: body.paymentMethodTypes,
        capturedMethodType: body.capturedMethodType || null, walletCardSave: Boolean(body.walletCardSave),
        publishableKey: body.publishableKey || d.publishableKey,
      } : d));
      return true;
    } catch {
      return false;
    } finally {
      replacingRef.current = false;
    }
  }, [token, busy, refresh]);

  // Estimate terms (Book at the Table): a request the office marked for them carries
  // `terms` on every device, until the customer's acceptance is recorded. The box and the
  // termite note live outside the card form, so both plan choices see them. The card
  // save and the annual-prepay choice are refused by the server (409 terms_required)
  // until POST /accept-terms succeeds; this page ticks and records first, then goes on.
  // Once recorded they are not asked for again this visit.
  const terms = !termsRecorded ? (data?.terms || null) : null;
  const termsNotice = data?.consumerNotice || null;
  const termsBlocking = !!terms && !termsAccepted;
  const recordTerms = useCallback(async () => {
    if (!terms) return true;
    try {
      const res = await fetch(`${secureCardUrl(token)}/accept-terms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ terms_version: terms.version, terms_scope: terms.scope, consumer_notice_shown: !!termsNotice }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setTermsRecorded(true);
        return true;
      }
      // The terms moved since this page loaded: only a reload shows the current ones.
      if (res.status === 409 && (body.code === 'terms_changed' || body.code === 'TERMS_VERSION_STALE')) {
        setTermsChanged(true);
        setError(TERMS_CHANGED_MESSAGE);
        return false;
      }
      if (res.status === 409 && body.code === 'request_closed') {
        await refresh();
        return false;
      }
      setError(body.error || 'We could not record your acceptance. Please try again.');
    } catch {
      setError('We could not record your acceptance. Please try again.');
    }
    return false;
  }, [terms, termsNotice, token, refresh]);

  // The server says the terms are still outstanding (another tab, a stale page): show the
  // box again from fresh data.
  const reopenTerms = useCallback(async (message) => {
    setTermsRecorded(false);
    setTermsAccepted(false);
    await refresh();
    setError(message || 'Please accept the estimate terms first.');
  }, [refresh]);

  const handleSave = useCallback(async (walletIntentId) => {
    const fromWallet = typeof walletIntentId === 'string' && walletIntentId ? walletIntentId : null;
    if (!fromWallet && (busy || replacingRef.current || termsBlocking || !captureRef.current?.isReady())) return;
    setBusy(true);
    setError(null);
    // Hoisted so the completion_in_progress retry below can re-POST the
    // SAME SetupIntent — the server pins the webhook-first echo to it.
    let confirmedIntentId = fromWallet;
    try {
      if (!confirmedIntentId) {
        confirmedIntentId = await confirmSecureCapture({ recordTerms, captureRef, setError });
        if (!confirmedIntentId) return;
      }
      await complete(confirmedIntentId);
      // Re-pull the payload so the secured confirmation renders the FROZEN
      // row terms, never this render's pre-completion disclosure (Codex
      // #3153 r16 — a concurrent tab or a monotonic-down stamp can make
      // the stale note wrong in either direction). Secured fallback on a
      // refetch hiccup — the save already succeeded (r21).
      await refreshOrSecured();
    } catch (err) {
      // The visit was cancelled / became payer-billed since the page
      // loaded — nothing to save; show the "nothing needed" state.
      if (err?.code === 'no_longer_needed') {
        setState('closed');
        return;
      }
      // The Stripe webhook (or another tab) won the completion claim and
      // is saving this card right now — the SetupIntent already succeeded,
      // so the durable webhook path finishes it. Not a failure. But the
      // webhook tail carries no disclosure echo and stamps non-sticky, so
      // when THIS render disclosed the sticky window, retry /complete
      // until the row exits 'completing' and the echo records on the
      // completed row idempotently (Codex #3342 r10 P1) — unlike the 3DS
      // return there are no URL params here, so a reload never retries
      // and in-page retries are the only chance to record it. Exhaustion
      // renders secured without the echo: the marker stays false, which
      // fails toward the customer (non-sticky), never toward a charge.
      if (err?.code === 'completion_in_progress') {
        if (pendingStickyEcho() && confirmedIntentId) {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await new Promise((resolve) => { setTimeout(resolve, 1500 * (attempt + 1)); });
            try {
              await complete(confirmedIntentId);
              break;
            } catch (retryErr) {
              if (retryErr?.code !== 'completion_in_progress'
                && retryErr?.code !== 'consent_echo_failed') break;
            }
          }
        }
        // A standalone link mid-completion falls back to "finishing up",
        // never a success the server has not confirmed.
        await refreshOrSecured(data?.kind === 'customer' ? 'saving' : 'secured');
        return;
      }
      if (err?.code === 'terms_required') {
        await reopenTerms(err.message);
        return;
      }
      // The server requires a recorded plan selection before the capture
      // may complete (another tab may have changed it) — re-pull so the
      // plan choice renders with current truth.
      if (err?.code === 'plan_required') {
        await refresh();
        setError('Please choose how you’d like to pay, then save your card.');
        return;
      }
      // Bank no longer offered (gate off / ACH state changed after the form
      // loaded): re-pull so the server mints the card-only generation — a
      // retry on the same succeeded bank intent can only refuse again.
      if (err?.code === 'bank_not_allowed') {
        // The replacement intent remounts the capture (key above); reset
        // the gate state so the CTA cannot fire under the old consent.
        setCaptureState({ ready: false, agreed: false, loadFailed: false });
        await refresh();
        setError('Bank accounts aren’t available right now — please use a card.');
        return;
      }
      // The authorization text changed under this tab: a fresh load renders
      // (and re-mints under) the current text.
      if (err?.code === CONSENT_VERSION_STALE_CODE) {
        setError(err.message || CONSENT_VERSION_STALE_MESSAGE);
        return;
      }
      setError('We could not finish saving your card. Please try again, or text us and we’ll help.');
    } finally {
      setBusy(false);
    }
  }, [busy, termsBlocking, recordTerms, reopenTerms, complete, refresh, refreshOrSecured, pendingStickyEcho, data?.kind]);

  // Tap to Pay: the same gates as the typed save (consent ticked, terms recorded), then the
  // app takes the tap and the server completes the request. The consent values are the ones
  // the typed save attests: this bundle's text version, the fee number the page showed and the
  // sticky echo THIS tab rendered.
  const handleTapSave = useCallback(async () => {
    if (busy || replacingRef.current || termsBlocking || termsChanged) return;
    if (!captureState.agreed || captureState.methodType === 'us_bank_account') return;
    setBusy(true);
    setTapBusy(true);
    setError(null);
    try {
      if (!(await recordTerms())) return;
      const outcome = await requestTapSave({
        consentTextVersion: CONSENT_VERSION,
        agreed: true,
        feeDisclosedAmount: Number.isFinite(data?.cancelFeeAmount) ? data.cancelFeeAmount : null,
        disclosureVersion: pendingStickyEcho(),
      });
      if (outcome.status === 'succeeded') {
        // The server completed the request: re-pull so the saved-card view renders.
        await refreshOrSecured();
      } else if (outcome.status === 'failed') {
        setError(outcome.message);
      }
    } finally {
      setTapBusy(false);
      setBusy(false);
    }
  }, [busy, termsBlocking, termsChanged, captureState.agreed, captureState.methodType, recordTerms, data?.cancelFeeAmount, pendingStickyEcho, refreshOrSecured]);

  const selectPlan = useCallback(async (plan) => {
    if (planBusy) return;
    setPlanBusy(true);
    setError(null);
    try {
      // The annual-prepay choice never reaches a card save, so the estimate terms are
      // ticked and recorded BEFORE the plan is chosen (and the QR or pay page shown).
      if (plan === 'prepay_annual' && termsBlocking) {
        setError(`Please tick “I accept estimate ${terms.estimateRef} and its terms.” before you choose to prepay.`);
        return;
      }
      if (plan === 'prepay_annual' && !(await recordTerms())) return;
      const res = await fetch(`${secureCardUrl(token)}/select-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        if (plan === 'prepay_annual' && body.payUrl) {
          if (handoffMode) {
            // Hand-off mode never opens a pay page on the owner's phone: the
            // customer scans a code and finishes on their own phone.
            setSelectedPlan(plan);
            setPrepayQr(true);
            return;
          }
          // Payment happens on the invoice pay page — hand the customer off.
          window.location.assign(body.payUrl);
          return;
        }
        setPrepayQr(false);
        if (state === 'prepay_selected') {
          // Switching back to per-application retired the prepay invoice
          // server-side — re-pull so the page renders the ready plan view
          // with the selection recorded.
          await refresh();
          return;
        }
        setSelectedPlan(plan);
        return;
      }
      if (body.code === 'terms_required') { await reopenTerms(body.error); return; }
      if (body.code === 'no_longer_needed') { setState('closed'); return; }
      if (body.code === 'already_secured') { setState('secured'); return; }
      // plan_unavailable / conflicts: the server state moved — re-render truth.
      const wasSwitch = state === 'prepay_selected';
      await refresh();
      if (wasSwitch) {
        setError('That change couldn’t be completed — if you just paid your annual invoice you’re all set; otherwise please try again in a moment.');
      }
    } catch {
      setError('We could not save your choice. Please try again, or text us and we’ll help.');
    } finally {
      setPlanBusy(false);
    }
  }, [planBusy, token, refresh, state, handoffMode, termsBlocking, terms, recordTerms, reopenTerms]);

  // Book at the Table: the customer chose prepay before the office marked the request,
  // so the server withholds the pay link until the estimate terms are recorded. Record
  // them, then re-pull: the payload comes back with the pay link.
  const acceptPrepayTerms = useCallback(async () => {
    if (planBusy || termsBlocking) return;
    setPlanBusy(true);
    setError(null);
    try {
      if (await recordTerms()) await refresh();
    } finally {
      setPlanBusy(false);
    }
  }, [planBusy, termsBlocking, recordTerms, refresh]);

  const greeting = data?.firstName ? `${data.firstName}, you` : 'You';
  // Standalone Auto Pay setup link (GATE_AUTOPAY_SETUP_LINK): no visit,
  // no fee disclosure, no plan choice — the same capture with its own copy.
  const standalone = data?.kind === 'customer';
  const copy = data?.saveOnly ? SAVE_ONLY_COPY : AUTO_PAY_COPY;
  const bankOffered = Array.isArray(data?.paymentMethodTypes) && data.paymentMethodTypes.includes('us_bank_account');
  // The customer's own link (hand-off prepay QR): absolute, so a phone camera opens it.
  const secureLinkUrl = `${window.location.origin}/secure/${token}`;

  if (state === 'loading') {
    return (
      <Shell locked={handoffMode}>
        <Card><div style={{ fontSize: 16, color: S.body }}>Loading your appointment&hellip;</div></Card>
      </Shell>
    );
  }

  // A tablet handed over by the technician shows no way to leave the page.
  const stateContact = handoffMode ? 'none' : undefined;

  if (state === 'notfound') {
    return (
      <Shell locked={handoffMode}>
        <PublicStateCard state="not-found" resource="page" contact={stateContact} />
      </Shell>
    );
  }

  // `unavailable` is set when the payload fetch throws (refresh() and the
  // initial load both do it) but had NO branch of its own, so it fell all the
  // way through to the ready render and showed the card-capture form for an
  // appointment that never loaded — `data` is null there, and only the visit
  // summary was guarded. A failed load is a transient error, so it gets the
  // error card and a retry.
  if (state === 'unavailable') {
    return (
      <Shell locked={handoffMode}>
        <PublicStateCard state="error" resource="page" contact={stateContact} onRetry={retryLoad} />
      </Shell>
    );
  }

  if (state === 'stale_bundle') {
    return (
      <Shell locked={handoffMode}>
        <PublicStateCard state="error" contact="none" title={<>Please refresh this page</>} onRetry={() => window.location.reload()}>
          {CONSENT_VERSION_STALE_MESSAGE} Your link is still valid.
        </PublicStateCard>
      </Shell>
    );
  }

  if (state === 'closed') {
    return (
      <Shell locked={handoffMode}>
        <PublicStateCard
          state="expired"
          contact={stateContact}
          title={standalone ? 'This link is no longer active' : 'Nothing needed here'}
        >
          {standalone
            ? copy.closed
            : <>This appointment doesn&rsquo;t need a card on file anymore. If anything changed, text or call us — we&rsquo;re happy to help.</>}
        </PublicStateCard>
        <BackToAccountButton />
      </Shell>
    );
  }

  if (state === 'secured') {
    return (
      <Shell locked={handoffMode}>
        <Card>
          <h1 style={{ fontFamily: FONTS.heading, fontSize: 22, margin: 0, color: S.text }}>
            {data?.firstName ? `You're all set, ${data.firstName}!` : 'You’re all set!'}
          </h1>
          <p style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginTop: 10 }}>
            {standalone
              ? copy.saved
              : 'Your card is on file and your appointment is secured. Nothing was charged today — your card is only charged after your service is completed.'}
          </p>
          {/* Frozen fee terms ride the secured payload for page-consented
              rows (Codex #3153 r9): the confirmation must not read as an
              unqualified "only after completion" when a no-show/late-cancel
              fee was agreed to. Absent for auto-secured visits (no fee). */}
          {data?.cancelFeeNote ? (
            <p style={{ fontSize: 14, color: S.muted, lineHeight: 1.5, marginTop: 6 }}>
              {data.cancelFeeNote}
            </p>
          ) : null}
          {/* Exhausted consent-echo retries (pre-push r9 P1): the card is
              saved, but the fee-terms recording needs one more /complete —
              tell the customer to refresh (the kept 3DS params retry it). */}
          {error ? (
            <div role="alert" style={{ color: '#C8312F', fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
          ) : null}
          {data ? <VisitSummary data={data} /> : null}
          {handoffMode ? null : <ContactRow />}
          {/* Native app + signed in only; the locked (hand-off) shell hides it. */}
          <BackToAccountButton />
        </Card>
      </Shell>
    );
  }

  // Standalone link mid-completion (the server holds the completion claim):
  // the method is saved at Stripe but Auto Pay is not confirmed yet — say
  // so, never "set up", and never re-show the form.
  if (state === 'saving') {
    return (
      <Shell locked={handoffMode}>
        <Card>
          <h1 style={{ fontFamily: FONTS.heading, fontSize: 22, margin: 0, color: S.text }}>Finishing up&hellip;</h1>
          <p style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginTop: 10 }}>
            {copy.saving}
          </p>
          {handoffMode ? null : <ContactRow />}
        </Card>
      </Shell>
    );
  }

  if (state === 'prepay_selected') {
    return (
      <Shell locked={handoffMode}>
        <Card>
          <h1 style={{ fontFamily: FONTS.heading, fontSize: 22, margin: 0, color: S.text }}>
            {data?.firstName ? `${data.firstName}, you chose the annual plan` : 'You chose the annual plan'}
          </h1>
          <p style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginTop: 10 }}>
            Your annual prepay invoice is ready. Pay it once and every visit
            this year is covered — no charges after your visits.
          </p>
          {data?.cancelFeeNote ? (
            <p style={{ fontSize: 14, color: S.muted, lineHeight: 1.5, marginTop: 6 }}>
              {data.cancelFeeNote}
            </p>
          ) : null}
          {data ? <VisitSummary data={data} /> : null}
          {/* The Florida note stands on its own: a termite estimate has no terms. */}
          {termsNotice?.text ? (
            <p role="note" data-testid="terms-notice" style={{ fontSize: 14, color: S.body, lineHeight: 1.5, margin: '14px 0 0' }}>
              {termsNotice.text}
            </p>
          ) : null}
          {terms ? (
            // Book at the Table: the estimate terms come before the pay link (the
            // server sends no pay link until they are recorded).
            <>
              <HandoffTermsBox terms={terms} checked={termsAccepted} onChange={setTermsAccepted} disabled={planBusy} />
              <button
                type="button"
                onClick={acceptPrepayTerms}
                disabled={planBusy || termsBlocking}
                style={{ ...PRIMARY_CTA, marginTop: 16, opacity: planBusy || termsBlocking ? 0.55 : 1 }}
              >
                {planBusy ? 'Saving…' : 'Accept and continue'}
              </button>
              {termsChanged ? (
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  style={{ ...PRIMARY_CTA, marginTop: 12, background: '#FFFFFF', color: S.text, border: `1px solid ${S.border}` }}
                >
                  Reload
                </button>
              ) : null}
            </>
          ) : handoffMode ? (
            // Hand-off mode: no pay page on the owner's phone — the customer
            // scans the code and pays on their own phone.
            <HandoffPrepayQr url={secureLinkUrl} onBack={() => selectPlan('per_application')} busy={planBusy} />
          ) : (
            <>
              {data?.payUrl ? (
                <a href={data.payUrl} data-glass-accent="" data-glass-size="primary" style={{ ...PRIMARY_CTA, marginTop: 16 }}>
                  Pay your annual invoice
                </a>
              ) : null}
              {/* The card form is deliberately NOT rendered here: switching to
                  per-visit must first succeed server-side (it voids the pending
                  annual invoice and cancels its term). On success selectPlan
                  re-pulls the payload and the page renders the ready plan view
                  with the capture form; on refusal the error shows instead —
                  never a card save recorded against a live annual selection. */}
              <button
                type="button"
                onClick={() => selectPlan('per_application')}
                disabled={planBusy}
                style={{
                  ...PRIMARY_CTA,
                  marginTop: 10,
                  background: '#FFFFFF',
                  color: S.text,
                  border: `1px solid ${S.border}`,
                  fontWeight: 700,
                  opacity: planBusy ? 0.55 : 1,
                }}
              >
                {planBusy ? 'Switching…' : 'Save a card and pay per application instead'}
              </button>
            </>
          )}
          {error ? (
            <div role="alert" style={{ color: '#C8312F', fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
          ) : null}
          {handoffMode ? null : <ContactRow />}
        </Card>
      </Shell>
    );
  }

  if (state !== 'ready' || !data?.clientSecret) {
    return (
      <Shell locked={handoffMode}>
        <Card>
          <h1 style={{ fontFamily: FONTS.heading, fontSize: 22, margin: 0, color: S.text }}>We hit a snag</h1>
          <p style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginTop: 10 }}>
            The secure card form isn&rsquo;t available right now. Text or call us
            and we&rsquo;ll take care of it.
          </p>
          {handoffMode ? null : <ContactRow />}
        </Card>
      </Shell>
    );
  }

  // Plan-choice lane: planContext rides the payload only while the gate is
  // on AND the booked series priced soundly — its absence renders the
  // original card-only page unchanged.
  const planContext = data?.planContext || null;
  const planRecurring = planContext?.mode === 'recurring';
  const planOneTime = planContext?.mode === 'one_time';
  // Recurring plan pages hold the card form back until a plan is picked;
  // everything else (one-time, gate off) shows it immediately as today.
  const showCapture = !planRecurring || selectedPlan === 'per_application';
  const termsPending = termsBlocking || termsChanged;
  const saveDisabled = busy || !(captureState.ready && captureState.agreed) || termsPending;
  // The tap is card-only: a ticked bank authorization is not consent to save a card.
  const tapOffered = tapSaveOn && !standalone && appCapabilities.includes(SAVE_CARD_CAPABILITY);
  const tapDisabled = busy || !captureState.agreed || captureState.methodType === 'us_bank_account' || termsPending;

  return (
    <Shell locked={handoffMode}>
      <Card>
        <h1 style={{ fontFamily: FONTS.heading, fontSize: 22, margin: 0, color: S.text }}>
          {standalone
            ? copy.title(data.firstName)
            : planRecurring
              ? (data?.firstName ? `${data.firstName}, choose how you’d like to pay` : 'Choose how you’d like to pay')
              : <>{greeting}&rsquo;re one step from all set</>}
        </h1>
        <p style={{ fontSize: 16, color: S.body, lineHeight: 1.55, marginTop: 10 }}>
          {standalone
            ? copy.intro(bankOffered)
            : planRecurring
              ? 'Your appointment is booked. Pick a plan below, add a card, and you’re all set.'
              : 'Add a card on file to secure your visit. Nothing is charged today — your card is only charged after your service is completed.'}
        </p>
        {data?.cancelFeeNote ? (
          <p style={{ fontSize: 14, color: S.muted, lineHeight: 1.5, marginTop: 6 }}>
            {data.cancelFeeNote}
          </p>
        ) : null}
        <VisitSummary data={data} />
        {planOneTime ? (
          <div
            data-glass="soft"
            style={{
              background: '#F8FCFE',
              border: '1px solid #CFE7F5',
              borderRadius: 10,
              padding: '14px 16px',
              marginTop: 12,
              display: 'flex',
              alignItems: 'baseline',
              justifyContent: 'space-between',
            }}
          >
            <span style={{ fontSize: 14, fontWeight: 700, color: S.text }}>Your service total</span>
            <span style={{ fontSize: 22, fontWeight: 700, color: S.text }}>{fmtMoney(planContext.perVisit)}</span>
          </div>
        ) : null}
        {planRecurring ? (
          <SecurePlanChoice
            planContext={planContext}
            selected={selectedPlan}
            onSelect={selectPlan}
            disabled={planBusy || busy}
          />
        ) : null}
        {termsNotice?.text ? (
          <p role="note" data-testid="terms-notice" style={{ fontSize: 14, color: S.body, lineHeight: 1.5, margin: '14px 0 0' }}>
            {termsNotice.text}
          </p>
        ) : null}
        <HandoffTermsBox terms={terms} checked={termsAccepted} onChange={setTermsAccepted} disabled={busy || planBusy} />
        {termsChanged ? (
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ ...PRIMARY_CTA, marginTop: 12, background: '#FFFFFF', color: S.text, border: `1px solid ${S.border}` }}
          >
            Reload
          </button>
        ) : null}
        {handoffMode && planRecurring && prepayQr && selectedPlan === 'prepay_annual' ? (
          <HandoffPrepayQr url={secureLinkUrl} onBack={() => selectPlan('per_application')} busy={planBusy} />
        ) : null}
        {showCapture ? (
          <>
            <InlineAutoPayCapture
              // Keyed on the intent: a replacement intent (bank refused →
              // card-only re-mint) gets a FRESH capture — new Elements, reset
              // ready/agreed/tender — never a stale instance with the old
              // consent still ticked (GH Codex P1).
              key={data.clientSecret}
              ref={captureRef}
              intent={{ clientSecret: data.clientSecret, setupIntentId: data.setupIntentId || null, publishableKey: data.publishableKey, paymentMethodTypes: data.paymentMethodTypes, capturedMethodType: data.capturedMethodType || null, walletCardSave: Boolean(data.walletCardSave) }}
              loadStripeSdk={loadStripeSdk}
              busy={busy}
              onStateChange={setCaptureState}
              onReplace={handleReplace} {...copy.capture}
              // Replay copy matches the surface (GH Codex #4163 r2 P2): a
              // one-time visit has no plan.
              savedFor={standalone ? copy.savedFor : (planRecurring ? 'this plan' : 'this visit')}
              // Hand-off mode: the owner's own Apple Pay / Google Pay is never offered.
              hideWallets={handoffMode} walletBlocked={termsPending}
              onBeforeWalletConfirm={recordTerms} onWalletSaved={(si) => handleSave(si.id)} onWalletBusyChange={setBusy}
            />
            {error ? (
              <div role="alert" style={{ color: '#C8312F', fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
            ) : null}
            <button
              type="button"
              data-glass-accent=""
              data-glass-size="primary"
              onClick={handleSave}
              disabled={saveDisabled}
              style={{
                ...PRIMARY_CTA,
                marginTop: 16,
                opacity: saveDisabled ? 0.55 : 1,
                cursor: saveDisabled ? 'default' : 'pointer',
              }}
            >
              {busy
                ? 'Saving…'
                : standalone
                  ? copy.save(captureState.methodType === 'us_bank_account')
                  : (planRecurring ? 'Save card & confirm my plan' : 'Save card & secure my visit')}
            </button>
            {tapOffered ? (
              <div data-testid="tap-to-pay-option">
                <button
                  type="button"
                  onClick={handleTapSave}
                  disabled={tapDisabled}
                  style={{
                    ...PRIMARY_CTA,
                    marginTop: 12,
                    background: '#FFFFFF',
                    color: S.text,
                    border: `1px solid ${S.border}`,
                    opacity: tapDisabled ? 0.55 : 1,
                    cursor: tapDisabled ? 'default' : 'pointer',
                  }}
                >
                  {tapBusy ? 'Waiting for your card…' : 'Tap your card on this phone'}
                </button>
                <p style={{ textAlign: 'center', fontSize: 14, color: S.muted, lineHeight: 1.5, marginTop: 8, marginBottom: 0 }}>
                  The next screen shows where to hold your card.
                </p>
              </div>
            ) : null}
            {(planRecurring || planOneTime) ? (
              <p style={{ textAlign: 'center', fontSize: 16, color: S.muted, lineHeight: 1.5, marginTop: 10, marginBottom: 0 }}>
                Nothing is charged today.
              </p>
            ) : null}
            {captureState.loadFailed ? (
              <p style={{ fontSize: 14, color: S.body, lineHeight: 1.5, marginTop: 12 }}>
                Having trouble with the card form? Text or call us and we&rsquo;ll
                send a fresh link.
              </p>
            ) : null}
          </>
        ) : (
          error ? (
            <div role="alert" style={{ color: '#C8312F', fontSize: 14, lineHeight: 1.5, marginTop: 12 }}>{error}</div>
          ) : null
        )}
      </Card>
    </Shell>
  );
}
