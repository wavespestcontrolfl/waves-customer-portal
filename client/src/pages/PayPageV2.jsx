// client/src/pages/PayPageV2.jsx
//
// Customer-facing pay page (V2). Renders the Stripe Payment Element,
// credit-card surcharge (up to 2.9%) disclosure, save-card consent, and on success
// redirects to /receipt/:token. The single most security-and-money-
// critical page in the customer-facing portal.
//
// Endpoints:
//   GET  /api/billing/v2/invoice/:token        (invoice details by
//                                               public token, no auth)
//   POST /api/billing/v2/intent                (create PaymentIntent,
//                                               server computes amount)
//   POST /api/billing/v2/card                  (save method post-pay)
//   GET  /api/billing/v2/cards                 (list saved methods)
//
// Server orchestrators Codex follows via the endpoints above:
//   server/services/stripe.js                  (computeChargeAmount,
//                                               ensureStripeCustomer,
//                                               PI create/confirm)
//   server/routes/billing-v2.js                (PI route handler)
//   server/routes/stripe-webhook.js            (signature verify,
//                                               idempotency table,
//                                               event dispatch)
//   server/services/billing-cron.js            (monthly billing,
//                                               retry ladder Day 1/3/5)
//
// Customer-facing styling (CLAUDE.md): warm tone, Luckiest Guy /
// Baloo 2, gold pill, mascot. Do NOT apply admin monochrome rules.
//
// Audit focus — CLIENT:
// - Stripe SDK loaded once, cached in module scope. Confirm subsequent
//   page mounts don't re-load the script (would re-prompt user agents
//   and slow first-paint).
// - Surcharge disclosure: two-step quote/finalize flow ensures the customer
//   sees the exact surcharge before payment. Credit cards = up to 2.9%.
//   Debit/prepaid/ACH = 0%. Server is authoritative for surcharge calculation.
// - Confirm button single-flight: Stripe Payment Intent confirm is
//   slow (~2-5s). Double-click must not double-confirm. Standard
//   pattern is disable-on-submit + idempotency key.
// - Save-card consent: SaveCardConsent checkbox state must persist
//   to the payment method row only when true. A consent miss here
//   creates a future autopay charge the customer never agreed to.
// - Token validation: GET /api/billing/v2/invoice/:token has no auth
//   (it's a public link). Server must validate the token format
//   (cryptographic, not sequential) and rate-limit guesses.
// - Receipt redirect: on success, redirect to /receipt/:token. Confirm
//   the redirect happens AFTER the webhook confirms payment (or that
//   the receipt page handles "still confirming" gracefully) — a
//   premature redirect on a 3DS-required payment shows "paid" before
//   the auth completes.
//
// Audit focus — SERVER (Codex follows imports):
// - stripe-webhook.js signature verification: stripe.webhooks
//   .constructEvent must run BEFORE any DB writes. A handler that
//   processes the body before verifying is the standard
//   Stripe-webhook-replay-attack vulnerability.
// - Idempotency table (stripe_webhook_events): event.id must be
//   recorded BEFORE processing. If the table write happens after,
//   a Stripe retry races and we double-credit the invoice.
// - computeChargeAmount: credit-card surcharge (up to 2.9%) for confirmed
//   credit cards; 0% for debit/prepaid/unknown/ACH. Server-side
//   quoteInvoiceSurcharge determines the exact amount based on PM funding.
// - ensureStripeCustomer: customer-stripe linking. Confirm we don't
//   accidentally create a NEW Stripe Customer for an existing
//   customer (= duplicated card on file, broken autopay).
// - billing-cron.js monthly-billing guards: autopay disabled /
//   paused / wrong billing day must each skip the charge. Retry
//   ladder Day 1/3/5 must STOP on first success (no double-charge
//   if first retry succeeds but logs a transient error).
// - service_paused_at flag: a paused-service customer must not be
//   billed. Verify the cron checks this at fire time, not just at
//   enqueue time.
// - Refund webhook (charge.refunded): must update invoice status +
//   reverse the surcharge in our books to keep the revenue dashboard
//   accurate.
// - Dispute webhook (dispute.created): must flag the customer for
//   the operator to review before any further charges fire.
// COLORS is used ONLY inside the Stripe Elements appearance configs — the
// Stripe iframe can't resolve our CSS vars, so it needs literals. All inline
// page styles use theme-doc roles.
import { COLORS } from '../theme-brand';
import { CUSTOMER_SURFACE } from '../theme-customer';
import { DOC, DOC_FONT, DOC_EYEBROW, FS, FW, LH, SP, RADIUS, SHADOW, docButton } from '../theme-doc';
import { useGlassSurface } from '../glass/glass-engine';
import { useNoIndexMeta, usePageTitle } from '../hooks/useNoIndexMeta';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import Icon from '../components/Icon';
import {
  WavesShell,
  CustomerColumn,
  PublicStateCard,
  BrandCard,
  BrandButton,
  SerifHeading,
  HelpPhoneLink,
} from '../components/brand';
import DocumentActionBar from '../components/DocumentActionBar';
import { AccountHomeLink, signedInSafe } from '../components/brand/BackToAccount';
import SaveCardConsent from '../components/billing/SaveCardConsent';
import PropertyLineGroups from '../components/billing/PropertyLineGroups';
import PayPromoCode from '../components/billing/PayPromoCode';
import PayPlanChoice from '../components/billing/PayPlanChoice';
import { groupInvoiceLinesByProperty, invoiceDiscountRows } from '@waves/invoice-property-groups';
import { computeCardTotal, DEFAULT_CARD_SURCHARGE_RATE, CARD_SURCHARGE_NOTICE } from '../lib/cardSurcharge';
import { EXPRESS_WALLET_OPTIONS, runInvoiceExpressConfirm } from '../lib/expressCheckout';
import { formatInvoiceDate, isInvoiceDueDateOverdue } from '../lib/invoiceDates';
import { microdepositDetailFromNextAction, microdepositGuidance, microdepositSavedPhrases } from '../lib/microdeposit';
import { getStripe } from '../lib/stripeLoader';
import { WAVES_ADDRESS_LINE } from '../constants/business';
import { fetchWithNetworkRetry } from '../lib/fetchRetry';
import { consentAttestation, CONSENT_VERSION_STALE_MESSAGE, isConsentVersionStale } from '../lib/paymentMethodConsentText';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const payUrl = (tok, suffix = '') => `${API_BASE}/pay/${encodeURIComponent(tok || '')}${suffix}`;

function shouldDefaultSaveCard(search = '') {
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('saveCard') || params.get('save_card') || params.get('save-card');
    return /^(1|true|yes|default)$/i.test(String(raw || ''));
  } catch {
    return false;
  }
}

// Recurring acceptance pay links arrive with saveRequired=1
// (estimateInvoicePayUrlParams): a payment method on file is a signup
// precondition (owner ruling 2026-07-09 — per-application visits and prepay
// renewals auto-charge it), so the consent box renders checked + locked.
// URL param = pre-load display hint ONLY; the authority is the server's
// invoice.saveRequired (derived from billing_mode) and the pay endpoints
// force the flag server-side regardless of what the client sends
// (Codex #2507 P1 — a query param is user-editable).
function shouldRequireSaveCard(search = '') {
  try {
    const params = new URLSearchParams(search);
    return /^(1|true|yes)$/i.test(String(params.get('saveRequired') || ''));
  } catch {
    return false;
  }
}

function paymentErrorPayload(err, extra = {}) {
  return {
    message: err?.message || extra.message || 'Payment error',
    code: err?.code || err?.decline_code || err?.raw?.code || extra.code || null,
    stripeType: err?.type || err?.raw?.type || null,
    ...extra,
  };
}

// The Stripe instant bank-link (Financial Connections) can fail to finalize for
// certain institutions even after the bank reports success — the confirm returns
// "No account connected" / instant_verification_incomplete. Detect ONLY that
// specific case so the pay page can nudge the customer toward manual bank entry
// (routing + account), which sidesteps instant linking. Other errors are left
// untouched so the nudge never shows spuriously.
function isInstantLinkFailure(err) {
  const code = String(err?.code || err?.decline_code || err?.raw?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  return code === 'instant_verification_incomplete'
    || msg.includes('no account connected')
    || msg.includes("account can't be connected")
    || msg.includes('account cannot be connected');
}

function serverReportedError(message, {
  status = null,
  inProgress = false,
  microdepositPending = false,
  microdeposit = null,
  savedCardPending = false,
} = {}) {
  const err = new Error(message || 'Payment error');
  err.serverReported = true;
  if (status != null) err.status = status;
  err.inProgress = !!inProgress;
  err.microdepositPending = !!microdepositPending;
  err.microdeposit = microdeposit || null;
  err.savedCardPending = !!savedCardPending;
  return err;
}

function handleStaleOrThrowPayPhaseError(payload, fallbackMessage) {
  if (payload?.staleBalance) {
    window.location.reload();
    return new Promise(() => {});
  }
  throw serverReportedError(fallbackMessage);
}

function reportPaymentError(token, payload = {}) {
  if (!token || !payload.message) return;
  try {
    fetch(`${payUrl(token)}/error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify(payload),
    }).catch(() => {});
  } catch {
    // Best-effort telemetry only. Never block the customer payment UI.
  }
}

function fmtCurrency(n) {
  const v = Number(n || 0);
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtFileSize(bytes = 0) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

function isDiscountLineItem(item) {
  const amount = Number(item?.amount ?? ((Number(item?.quantity) || 1) * (Number(item?.unit_price) || 0)));
  return item?._kind === 'discount' || item?.discount_for || amount < 0;
}

// Acceptance-deposit credit lines are prior payments, not discounts — they
// stay out of the item table but MUST surface in the totals block, or the
// visible rows won't reconcile to the total (subtotal $100 → total $51 with
// nothing explaining the gap).
function depositCreditTotalFromLineItems(lineItems) {
  return (lineItems || [])
    .filter((item) => item?.category === 'deposit_credit')
    .reduce((sum, item) => {
      const amount = Number(item?.amount ?? ((Number(item?.quantity) || 1) * (Number(item?.unit_price) || 0)));
      return sum + (Number.isFinite(amount) ? Math.abs(amount) : 0);
    }, 0);
}

function fmtDate(d) {
  return formatInvoiceDate(d);
}

// Coverage sentence for an annual-prepay invoice. Returns null for ordinary
// invoices. prepay is the normalized descriptor from the /pay/:token payload.
function annualPrepayCalloutText(prepay) {
  if (!prepay) return null;
  const months = prepay.coverageMonths;
  const spanLabel = months ? `${months} months of service` : 'a full year of service';
  const start = prepay.termStart ? fmtDate(prepay.termStart) : null;
  const end = prepay.termEnd ? fmtDate(prepay.termEnd) : null;
  let body = `This is an annual prepayment — it covers ${spanLabel}`;
  if (start && end) body += `, ${start} through ${end}`;
  body += '.';
  if (prepay.setupFeeWaived) body += ' Your one-time setup fee is waived.';
  return body;
}

const subtlePanel = {
  background: CUSTOMER_SURFACE.page,
  border: `1px solid ${CUSTOMER_SURFACE.border}`,
  borderRadius: RADIUS.input,
};

// The shared uppercase eyebrow spec (DOC_EYEBROW); margin stays a
// per-call-site delta, so zero out the token's default.
const eyebrow = { ...DOC_EYEBROW, marginBottom: 0 };

function fullName(customer = {}) {
  return [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'Waves customer';
}

function cityStateZip(customer = {}) {
  const region = [customer.state || (customer.city ? 'FL' : ''), customer.zip].filter(Boolean).join(' ');
  return [customer.city, region].filter(Boolean).join(customer.city && region ? ', ' : '');
}


function annualPrepayStatusLabel(term = {}) {
  const status = String(term.status || '').toLowerCase();
  if (status === 'payment_pending') return 'Prepay invoice pending';
  if (status === 'active') return 'Annual prepay active';
  if (status === 'renewal_pending') return 'Renewal pending';
  if (status === 'cancelled' || status === 'canceled') return 'Cancelled';
  if (status === 'refunded') return 'Refunded';
  return status ? status.replace(/_/g, ' ') : 'Annual prepay';
}

function AnnualPrepayInvoicePanel({ term }) {
  if (!term) return null;
  const pending = term.status === 'payment_pending';
  return (
    <div style={{
      ...subtlePanel,
      padding: SP.md,
      marginBottom: SP.lg,
      display: 'grid',
      gap: SP.xs,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SP.sm, flexWrap: 'wrap' }}>
        <div style={{ ...eyebrow, color: pending ? '#9A6200' : DOC.success }}>
          {annualPrepayStatusLabel(term)}
        </div>
        {term.prepayAmount != null && (
          <div style={{ fontFamily: DOC_FONT, fontSize: FS.body, fontWeight: FW.bold, color: DOC.ink }}>
            {fmtCurrency(term.prepayAmount)}
          </div>
        )}
      </div>
      <div style={{ fontSize: FS.body, lineHeight: LH.body, color: DOC.ink }}>
        {term.planLabel || 'Annual prepay plan'}
        {term.termStart || term.termEnd
          ? ` · coverage ${fmtDate(term.termStart)} through ${fmtDate(term.termEnd)}`
          : ''}
      </div>
      {pending && (
        <div style={{ fontSize: FS.body, lineHeight: LH.body, color: DOC.muted }}>
          Annual prepaid coverage activates after this invoice is paid.
        </div>
      )}
    </div>
  );
}

// The individual visits an annual prepayment covers, with each visit's share of
// the total. Makes the "full year" concrete — it's four dated services, not one.
// Tagged "Prepaid" once the term is active, "Included" while the invoice is
// still pending payment.
function CoverageVisitsList({ visits, status }) {
  if (!Array.isArray(visits) || visits.length === 0) return null;
  const prepaid = ['active', 'renewed', 'renewal_pending', 'switch_plan']
    .includes(String(status || '').toLowerCase());
  const tag = prepaid ? 'Prepaid' : 'Included';
  return (
    <>
      <ul style={{ listStyle: 'none', margin: '12px 0 0', padding: 0, display: 'grid', gap: SP.xs }}>
        {visits.map((v, i) => (
          <li key={i} style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: SP.sm,
            fontSize: FS.body,
            lineHeight: LH.snug,
            color: DOC.ink,
          }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs, minWidth: 0 }}>
              <span style={{ color: DOC.success, display: 'inline-flex' }}>
                <Icon name="check" size={14} strokeWidth={3} />
              </span>
              <span>Visit {i + 1} of {visits.length} · target {fmtDate(v.date)}</span>
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: SP.xs, whiteSpace: 'nowrap' }}>
              {v.amount != null && (
                <span style={{ fontFamily: DOC_FONT, color: DOC.muted }}>{fmtCurrency(v.amount)}</span>
              )}
              <span style={{ ...eyebrow, fontSize: FS.body, color: prepaid ? DOC.success : '#9A6200' }}>{tag}</span>
            </span>
          </li>
        ))}
      </ul>
      <div style={{ marginTop: SP.xs, fontSize: FS.body, lineHeight: LH.snug, color: DOC.muted }}>
        Target dates — your actual visits follow your regular service route.
      </div>
    </>
  );
}

function DetailBlock({ label, children }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ ...eyebrow, marginBottom: SP.xs }}>{label}</div>
      <div style={{ fontSize: FS.body, color: DOC.ink, lineHeight: LH.body }}>
        {children}
      </div>
    </div>
  );
}

function SummaryRow({ label, value, strong, muted }) {
  return (
    <div style={{
      display: 'flex',
      justifyContent: 'space-between',
      gap: SP.md,
      padding: strong ? '12px 0 0' : '8px 0',
      marginTop: strong ? SP.xs : 0,
      borderTop: strong ? `1px solid ${DOC.border}` : 'none',
      color: strong ? DOC.ink : DOC.muted,
      fontSize: strong ? FS.lead : FS.body,
      fontWeight: strong ? FW.bold : FW.medium,
      fontFamily: DOC_FONT,
    }}>
      <span>{label}</span>
      <span style={{
        color: muted ? DOC.muted : DOC.ink,
        fontFamily: DOC_FONT,
        fontWeight: strong ? FW.bold : FW.semibold,
        whiteSpace: 'nowrap',
      }}>
        {value}
      </span>
    </div>
  );
}

// ── Stripe Payment Element wrapper ─────────────────────────────────
// "Other ways to pay" — Zelle under checkout (2026-08-29; Zelle-only since
// 2026-09-02 — Venmo and PayPal were dropped over their fees). Collapsed by
// default so Stripe stays the headline path. Zelle has no webhook into this
// system, so the block is informational: the customer pays from their own
// banking app and the invoice stays open until the payment is recorded.
// Rendered only when the server sends `manualPayOptions` (env-driven, see
// pay-v2-helpers.js). Native data-glass markup like the rest of this page.
const PHONE_RE = /^\+?[\d\s().-]{7,}$/;
function formatPhoneDisplay(raw) {
  const d = String(raw).replace(/\D/g, '');
  const n = d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
  return n.length === 10 ? `(${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}` : raw;
}
function telHref(raw) {
  const d = String(raw).replace(/\D/g, '');
  return `tel:+${d.length === 10 ? `1${d}` : d}`;
}

// Brand mark — the Zelle logo glyph (simple-icons path data, CC0) on the
// app's brand-color tile. Purely decorative: the row's text carries the name.
const PAY_APP_MARKS = {
  zelle: { bg: '#6D1ED4', d: 'M13.559 24h-2.841a.483.483 0 0 1-.483-.483v-2.765H5.638a.667.667 0 0 1-.666-.666v-2.234a.67.67 0 0 1 .142-.412l8.139-10.382h-7.25a.667.667 0 0 1-.667-.667V3.914c0-.367.299-.666.666-.666h4.23V.483c0-.266.217-.483.483-.483h2.841c.266 0 .483.217.483.483v2.765h4.323c.367 0 .666.299.666.666v2.137a.67.67 0 0 1-.141.41l-8.19 10.481h7.665c.367 0 .666.299.666.666v2.477a.667.667 0 0 1-.666.667h-4.32v2.765a.483.483 0 0 1-.483.483Z' },
};
function PayAppMark({ app, size = 32 }) {
  const spec = PAY_APP_MARKS[app];
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false" style={{ flexShrink: 0, display: 'block' }}>
      {/* fill via inline style: the glass theme's `[data-glass-accent] *`
          rule repaints fill ATTRIBUTES navy (the header cluster sits inside
          the gold accent button); inline style keeps the brand marks. */}
      <rect width="32" height="32" rx="8" style={{ fill: spec.bg }} />
      <path d={spec.d} style={{ fill: '#FFFFFF' }} transform="translate(6 6) scale(0.8333)" />
    </svg>
  );
}

// Shared box treatment for the payment section (owner 2026-08-31: every
// box — surcharge info, method tiles, card form, consent, other-ways
// panel — wears the same soft-blue card).
const PAY_BOX = {
  background: '#EEF6FF',
  border: '1px solid #BFE4F8',
  borderRadius: RADIUS.input,
};

// Gold glass CTA (owner 2026-08-12: #04395E text on the gold accent).
const goldChipButton = {
  ...docButton('chip'),
  minHeight: 40,
  padding: '0 10px',
  fontSize: FS.body,
  fontWeight: FW.semibold,
  border: '1px solid rgba(255,238,180,0.92)',
  background: 'rgba(240,165,0,0.38)',
  color: COLORS.glassNavy,
  position: 'relative',
  width: '100%',
  textDecoration: 'none',
};

function CopyValueButton({ value, label, disabled = false }) {
  const [copied, setCopied] = useState(false);
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
  if (!canCopy) return <span aria-hidden="true" />;
  return (
    <button
      type="button"
      data-glass-accent=""
      disabled={disabled}
      aria-label={`Copy ${label}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          /* clipboard blocked — the value is still visible to copy by hand */
        }
      }}
      style={goldChipButton}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

// Three aligned columns — app | Open | Copy.
const PAY_ROW_GRID = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) 112px 76px',
  alignItems: 'center',
  columnGap: 6,
  paddingBottom: SP.sm,
};
const PAY_ROW_GRID_NARROW = {
  ...PAY_ROW_GRID,
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
  rowGap: SP.xs,
};

// The recipient rides env, not the invoice row, so a rotated recipient
// arrives with an unchanged invoice version and must be compared on its own.
const MANUAL_PAY_REVALIDATE_MS = 45_000;
function recipientsKey(opts) {
  return opts?.zelle?.recipient ?? null;
}

function OtherWaysToPay({ options, invoiceNumber, amountDue, token, version, onInvoiceChanged }) {
  const [open, setOpen] = useState(false);
  const [staleNotice, setStaleNotice] = useState('');
  // Fresh-read gate (codex r5 P1): Copy and the Zelle affordances cannot
  // re-fetch per click — clipboard writes need transient user activation,
  // which an awaited fetch spends (Safari). So the panel revalidates at the
  // moments of intent instead: when it is expanded, and whenever this tab
  // regains visibility (an old tab left open). Every control stays disabled
  // until a fresh read SUCCEEDS (codex r6 P1: a failed read re-enabling the
  // stale render would be worse than no read) — either unchanged, or the
  // panel re-rendered from the fresh payload with a notice — so what is
  // shown and copied is always the latest server truth.
  const [validated, setValidated] = useState(false);
  const validating = !validated;
  // aria-disabled + pointer-events:none only stops the mouse — Enter on a
  // focused anchor still navigates (pre-push P1). Drop it from the tab order
  // and cancel activation while a fresh read is pending or has failed.
  const anchorGuard = validating
    ? { tabIndex: -1, onClick: (e) => e.preventDefault() }
    : {};
  const readFresh = async () => {
    const res = await fetch(`${payUrl(token)}`);
    const fresh = await res.json().catch(() => null);
    const freshOpts = fresh?.manualPayOptions;
    const freshVersion = freshOpts?.version ?? fresh?.invoice?.version ?? null;
    const freshAmount = freshOpts?.amountDue ?? fresh?.invoice?.amountDue;
    // The fresh read is the only truth a control may act on (codex r4 P1 ×2):
    //  • creditPending on the fresh read (credit landed after the first GET
    //    while the version/gross stayed put) means /setup will reduce the
    //    invoice, so a gross transfer would overpay;
    //  • the recipients ride env, so a rotated handle arrives with an
    //    unchanged version and must be compared on its own.
    const unchanged = res.ok
      && !!freshOpts
      && !freshOpts.creditPending
      && (version == null || freshVersion === version)
      && Number(freshAmount) === Number(amountDue)
      && recipientsKey(freshOpts) === recipientsKey(options);
    return { fresh, unchanged };
  };
  const STALE_NOTICE = 'This invoice was just updated — the details above have been refreshed. Please try again.';
  // Expand / visibility / interval can overlap; only the LATEST read may
  // enable the controls (pre-push P1) — an older read finishing after a
  // newer one started would re-enable stale details.
  const readGenRef = useRef(0);
  const revalidate = async () => {
    const gen = ++readGenRef.current;
    setValidated(false);
    try {
      const { fresh, unchanged } = await readFresh();
      if (gen !== readGenRef.current) return;
      if (unchanged) {
        setStaleNotice('');
        setValidated(true);
        return;
      }
      setStaleNotice(STALE_NOTICE);
      // Only a fresh payload we can render from counts as validated; an
      // error body without an invoice leaves the stale controls disabled.
      if (fresh?.invoice) {
        onInvoiceChanged?.(fresh);
        setValidated(true);
      }
    } catch {
      if (gen !== readGenRef.current) return;
      setStaleNotice('Could not confirm the invoice details — check your connection and try again.');
    }
  };
  // The effect below is keyed on `open` only, so its handlers must never
  // capture a render's `revalidate` (pre-push P0: a panel opened while
  // /setup was pending would keep calling the callback from the render
  // where no PI existed). The ref always points at the latest closure —
  // latest props, latest onInvoiceChanged.
  const revalidateRef = useRef(revalidate);
  revalidateRef.current = revalidate;
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const run = () => revalidateRef.current?.();
    run();
    const onVisible = () => { if (document.visibilityState === 'visible') run(); };
    document.addEventListener('visibilitychange', onVisible);
    // A validation is not indefinite (pre-push P1): while the panel stays
    // open and visible, re-read on a short cadence so a recipient/amount
    // change lands within the window even with no focus change.
    const timer = setInterval(() => { if (document.visibilityState === 'visible') run(); }, MANUAL_PAY_REVALIDATE_MS);
    return () => { document.removeEventListener('visibilitychange', onVisible); clearInterval(timer); };
  }, [open]);
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 560 : false));
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => setNarrow(window.innerWidth < 560);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const recipient = options?.zelle?.recipient;
  if (!recipient) return null;
  const isPhone = PHONE_RE.test(recipient);
  const value = isPhone ? formatPhoneDisplay(recipient) : recipient;
  const hint = isPhone ? 'Send to our phone number' : 'Send to our email';
  // Phone renders on its own line — inline it overflowed the 390px viewport
  // ("Send to our phone number (941) 599-3489" clipped). Zelle has no
  // pay-link (it runs inside the customer's banking app); "Open Zelle" lands
  // on Zelle's find-your-bank page.
  const rowStyle = narrow ? PAY_ROW_GRID_NARROW : PAY_ROW_GRID;
  return (
    <div className="waves-no-print" style={{ marginTop: SP.lg }}>
      <button
        type="button"
        data-glass="soft"
        aria-expanded={open}
        aria-controls="waves-other-ways-to-pay"
        onClick={() => setOpen((v) => !v)}
        style={{
          position: 'relative',
          width: '100%',
          minHeight: 52,
          display: 'grid',
          gridTemplateColumns: 'auto minmax(0, 1fr) auto',
          alignItems: 'center',
          gap: SP.sm,
          padding: '8px 12px',
          // Owner 2026-09-03: not the gold CTA glass — the toggle reads as a
          // section header, so it takes the same soft panel treatment as the
          // Zelle box it opens (PAY_BOX), and the label always carries
          // "— Zelle" (wrapping on narrow viewports instead of hiding it).
          ...PAY_BOX,
          cursor: 'pointer',
          fontFamily: DOC_FONT,
          textAlign: 'left',
          color: COLORS.glassNavy,
        }}
      >
        <span style={{ borderRadius: 8, boxShadow: '0 0 0 2px rgba(255,255,255,0.85)', display: 'inline-flex' }} aria-hidden="true">
          <PayAppMark app="zelle" size={26} />
        </span>
        <span style={{ minWidth: 0, fontSize: FS.body, lineHeight: LH.snug }}>
          <span style={{ fontWeight: FW.semibold }}>Other ways to pay</span>
          <span style={{ opacity: 0.75 }}> — Zelle</span>
        </span>
        <span aria-hidden="true" style={{ display: 'inline-flex', transition: 'transform 200ms ease', transform: open ? 'rotate(180deg)' : 'none' }}>
          <Icon name="chevronDown" size={18} strokeWidth={2} />
        </span>
      </button>
      {open && (
        <div
          id="waves-other-ways-to-pay"
          data-glass="soft"
          style={{
            position: 'relative',
            marginTop: SP.sm,
            padding: `${SP.md}px ${SP.sm}px`,
            ...PAY_BOX,
          }}
        >
          <div style={rowStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: SP.sm, minWidth: 0, ...(narrow ? { gridColumn: '1 / -1' } : {}) }}>
              <PayAppMark app="zelle" />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: SP.xs, fontSize: FS.body, fontWeight: FW.semibold, color: DOC.ink }}>
                  Zelle
                  <span style={{
                    fontSize: FS.body,
                    fontWeight: FW.bold,
                    letterSpacing: '0.08em',
                    textTransform: 'uppercase',
                    color: DOC.success,
                    background: DOC.successBg,
                    border: `1px solid ${DOC.successBorder}`,
                    borderRadius: 999,
                    padding: '2px 8px',
                    lineHeight: LH.heading,
                  }}>
                    No fees
                  </span>
                </div>
                <div style={{ fontSize: FS.body, color: DOC.muted, marginTop: 2, overflowWrap: 'anywhere' }}>
                  {hint}
                  {isPhone ? (
                    <a href={telHref(recipient)} aria-disabled={validating || undefined} {...anchorGuard} style={{ color: DOC.ink, fontWeight: FW.medium, display: 'block', whiteSpace: 'nowrap', ...(validating ? { pointerEvents: 'none', opacity: 0.6 } : {}) }}>{value}</a>
                  ) : (
                    <span style={{ color: DOC.ink, fontWeight: FW.medium, display: 'block', whiteSpace: 'nowrap' }}>{value}</span>
                  )}
                </div>
              </div>
            </div>
            <a href="https://www.zellepay.com/get-started" target="_blank" rel="noopener noreferrer" data-glass-accent="" aria-disabled={validating || undefined} {...anchorGuard} style={{ ...goldChipButton, ...(validating ? { pointerEvents: 'none', opacity: 0.6 } : {}) }}>
              Open Zelle
            </a>
            <CopyValueButton value={value} label="Zelle address" disabled={validating} />
          </div>
          {staleNotice && (
            <p role="status" style={{ margin: `0 0 ${SP.sm}px`, fontSize: FS.body, color: DOC.danger, lineHeight: LH.body }}>{staleNotice}</p>
          )}
          <p style={{ margin: 0, paddingTop: SP.sm, borderTop: '1px solid rgba(4,57,94,0.12)', fontSize: FS.body, color: DOC.muted, lineHeight: LH.body }}>
            Put invoice <span style={{ color: DOC.ink, fontWeight: FW.semibold }}>{invoiceNumber}</span> in the memo.
            We mark the invoice paid once the money reaches our account — until then it stays open here.
          </p>
        </div>
      )}
    </div>
  );
}

// Passive clearance-timing notice for a WDO inspection report held until this
// invoice clears (owner 2026-11-28): shown above the bank-first payment form so
// buyers know card/debit releases the report right away while ACH waits 3-5 days.
function HeldWdoReportNotice({ heldReport }) {
  if (!heldReport) return null;
  return (
    <div
      role="note"
      data-testid="held-wdo-report-notice"
      style={{
        marginBottom: SP.md,
        padding: '12px 14px',
        borderRadius: RADIUS.input,
        background: '#F4F4F5',
        border: `1px solid ${DOC.border}`,
        color: DOC.ink,
        fontSize: FS.body,
        lineHeight: LH.body,
      }}
    >
      Your WDO inspection report is ready and emails automatically once payment clears. Card or debit unlocks it in about a minute; bank transfer takes 3–5 business days.
    </div>
  );
}

// ── Pay-page FAQ (always on; switch retired) ────────────────────────
// The payment questions at the end of the pay card, below the invoice
// details and above "Other ways to pay" (the card form moved above the
// details on 2026-11-06). Every answer restates a fact this page already carries (the
// method tiles, the consent copy, the bank-processing / verification
// states, the Zelle panel) — nothing here is a new business rule, and the
// surcharge percent is DERIVED from the same rate the tile shows, never a
// typed string. Native <details> so there is no state to fence; rendered
// only inside a payment panel, so it leaves with the panel on success /
// bank-processing.
const FAQ_SUMMARY = {
  listStyle: 'none',
  cursor: 'pointer',
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: SP.sm,
  padding: `${SP.sm}px 0`,
  fontSize: FS.body,
  fontWeight: FW.semibold,
  color: DOC.ink,
  lineHeight: LH.snug,
};
function PayFaqItem({ question, children }) {
  return (
    <details style={{ borderTop: '1px solid rgba(4,57,94,0.12)' }}>
      <summary style={FAQ_SUMMARY}>
        <span>{question}</span>
        <span aria-hidden="true" style={{ display: 'inline-flex', color: DOC.muted }}>
          <Icon name="chevronDown" size={16} strokeWidth={2} />
        </span>
      </summary>
      <p style={{ margin: 0, padding: `0 0 ${SP.sm}px`, fontSize: FS.bodyLg, color: DOC.muted, lineHeight: LH.body }}>
        {children}
      </p>
    </details>
  );
}
// What the customer pays now, before any card surcharge (owner 2026-12-26: the
// amount sits in the heading). The same figures as "Total due" and "Total due
// today" below: /setup's verdict once it answers, else the page's own preview.
// While account credit is still being applied there is no true figure to show.
function AmountToPay({ invoice, data, stripeSetup, serviceLabel }) {
  if (!stripeSetup && data.manualPayOptions?.creditPending) return null;
  const preview = data.previousBalance?.invoices?.length ? data.previousBalance : null;
  const amount = stripeSetup
    ? stripeSetup.baseAmount
    : preview?.combinedTotal ?? invoice.amountDue ?? invoice.total;
  const combined = stripeSetup ? stripeSetup.combined : preview;
  return (
    <div data-testid="amount-to-pay" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 10px', marginTop: SP.sm, color: DOC.ink }}>
      <span style={{ fontSize: FS.h1, fontWeight: FW.bold, lineHeight: LH.heading }}>{fmtCurrency(amount)}</span>
      <span style={{ fontSize: FS.bodyLg }}>{combined ? 'Includes your previous balance' : serviceLabel}</span>
    </div>
  );
}

const SEE_ALL = {
  background: 'none', border: 0, minHeight: 44, padding: 0, font: 'inherit', fontSize: FS.bodyLg, fontWeight: FW.semibold,
  color: DOC.ink, textDecoration: 'underline', textUnderlineOffset: 3, cursor: 'pointer',
};
// The four questions most customers ask; the rest open from the link (owner 2026-12-26).
function PayFaq({ cardSurchargeRate, zelle, saveRequired, thirdPartyBilled, bankFormReady = false }) {
  const [showAll, setShowAll] = useState(false);
  // Same derivation as PaymentForm's tile: the /setup rate when it has
  // answered, else the client mirror of the configured rate.
  const rate = Number(cardSurchargeRate);
  const pct = Number(((Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_CARD_SURCHARGE_RATE) * 100).toFixed(2)).toString();
  return (
    <div className="waves-no-print" style={{ marginTop: SP.lg }}>
      <div style={{ ...eyebrow, marginBottom: SP.xs }}>Payment questions</div>
      <div data-glass="soft" role="region" aria-label="Payment questions" style={{ position: 'relative', padding: `0 ${SP.sm}px`, ...PAY_BOX }}>
        <PayFaqItem question="Why is there a card fee, and how do I avoid it?">
          Credit cards entered directly carry a surcharge of up to {pct}% — the exact surcharge and
          total are shown before you confirm. Apple Pay and Google Pay are currently charged at
          the quoted amount with no surcharge, and debit cards, prepaid cards, and bank transfers have
          no added card surcharge{zelle ? ', and Zelle has no fees' : ''}. {CARD_SURCHARGE_NOTICE}
        </PayFaqItem>
        <PayFaqItem question="How long does a bank (ACH) payment take?">
          Bank transfers take a few business days to clear — there’s nothing more you need to do
          after you pay, and we’ll email your receipt once it settles. If your bank needs to be
          verified first, your statement will show a small deposit (or two) from Stripe in the next
          1–2 business days; use it to confirm your account and complete the payment.
        </PayFaqItem>
        <PayFaqItem question="The page or my bank link isn’t working. What do I do?">
          Reload this page and try once more. If your bank still won’t connect,{' '}
          {bankFormReady ? 'choose Bank account, then “Enter bank details manually”, or ' : 'you can '}pay with
          a card or a different account instead. Still stuck? Give us a call and we’ll sort it out
          — <HelpPhoneLink tone="dark" inline />.
        </PayFaqItem>
        <PayFaqItem question="I think this bill is wrong. Who do I contact?">
          Don’t pay it yet. Email billing@wavespestcontrol.com or call us with the invoice number
          and we’ll review it with you — <HelpPhoneLink tone="dark" inline />.
        </PayFaqItem>
        {showAll && (
          <>
            {zelle && (
              <PayFaqItem question="Can I pay by Zelle?">
                Yes — open “Other ways to pay” below for our Zelle details, put the invoice number in
                the memo, and send it from your own banking app. We mark the invoice paid once the money
                reaches our account; until then it stays open here.
              </PayFaqItem>
            )}
            {!thirdPartyBilled && (
              <PayFaqItem question="Is my card saved?">
                {saveRequired
                  ? 'A payment method on file is required for recurring service, so this one is saved after you pay. '
                  : 'Only if you check the box to save it before you pay. '}
                You can remove a saved method anytime in the Waves app or your customer portal, or by
                emailing billing@wavespestcontrol.com or calling us.
              </PayFaqItem>
            )}
            {/* Manual-entry steps only while the payment form (with its Bank
                account tile) is on the page; a setup failure hides the form. */}
            {bankFormReady && (
            <PayFaqItem question="My bank won’t let me sign in. How do I pay by bank?">
              You don’t need to sign in. Choose Bank account, then pick “Enter bank details manually”
              in the bank window, type your routing and account number, and press Pay. Stripe sends{' '}
              {microdepositSavedPhrases(null).deposits} to your account in 1–2 business days; follow the
              email you get to verify your account. The payment then starts processing, and we email
              your receipt once it clears. Bank payments have no added fee.
            </PayFaqItem>
            )}
            <PayFaqItem question="Will I get a receipt, and where is my invoice copy?">
              Yes — we email your receipt once the payment goes through (a bank transfer, once it
              settles). For a copy of this invoice, use PDF or Print at the top of this
              page.
            </PayFaqItem>
            <PayFaqItem question="Why is this the amount? Where is my WaveGuard discount?">
              Each service is listed above with its price. A WaveGuard membership discount shows on its
              own line under the subtotal, and “Total due” is what you pay after it.
            </PayFaqItem>
            <PayFaqItem question="Can I pay by check or cash?">
              Yes. Your technician can take a card, check or cash at the visit, and the office takes
              checks and cash too. Mail checks to Waves Pest Control, {WAVES_ADDRESS_LINE}, with the
              invoice number in the memo.
            </PayFaqItem>
            <PayFaqItem question="How do I pay from my bank automatically?">
              Future visits can be billed to a bank account kept on file. Call or email
              billing@wavespestcontrol.com and we’ll set it up with you.
            </PayFaqItem>
            <PayFaqItem question="Can I prepay for the year?">
              Yes — a year of pest or lawn service can be paid up front. Call us to set it up. If you
              cancel within 90 days, you’re refunded for the visits not yet done.
            </PayFaqItem>
            {!thirdPartyBilled && (
              <PayFaqItem question="Someone else is paying (a closing or a property manager). How does that work?">
                Call or email billing@wavespestcontrol.com before you pay and tell us who to bill.
                We’ll send the invoice to them instead.
              </PayFaqItem>
            )}
          </>
        )}
      </div>
      {!showAll && (
        <button type="button" onClick={() => setShowAll(true)} style={SEE_ALL}>See all questions</button>
      )}
    </div>
  );
}

function PaymentForm({ publishableKey, clientSecret, amount, paymentIntentId, token, cardSurchargeRate, onSuccess, onError, onBankVerificationPending, saveCard, saveCardLocked = false, onSaveCardChange, customerName, customerEmail, onPaymentIntentReplaced, onCombinedUpdate, thirdPartyBilled = false, initialMethod = 'card', onFormReadyChange }) {
  const mountRef = useRef(null);
  const expressMountRef = useRef(null);
  const elementsRef = useRef(null);
  const stripeRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [processing, setProcessing] = useState(false);
  // Synchronous mirror of `processing` for the submit/finalize single-flight
  // guards. State alone lags a double-tap in the same frame (both reads see
  // the stale false) — the ref flips before any await, same reasoning as
  // syncingAmountRef below. Kept in lockstep via setProcessingSync.
  const processingRef = useRef(false);
  const setProcessingSync = (value) => {
    processingRef.current = value;
    setProcessing(value);
  };
  const [elementError, setElementError] = useState(null);
  // Shown only after an instant bank-link (Financial Connections) failure, to
  // steer the customer to the manual routing/account entry that avoids it.
  const [showManualEntryHint, setShowManualEntryHint] = useState(false);
  // Stripe.js failed to load (network/blocker). The shared loader already
  // auto-retries; this surfaces a one-tap Retry once those are exhausted so the
  // customer never has to reload the whole page to recover.
  const [loadFailed, setLoadFailed] = useState(false);
  // Tells the page whether the method tiles are actually on screen (Elements
  // mounted, no load failure), so the FAQ's bank-entry steps only show then.
  useEffect(() => {
    onFormReadyChange?.(ready && !loadFailed);
  }, [ready, loadFailed]);
  useEffect(() => () => onFormReadyChange?.(false), []);
  const [loadNonce, setLoadNonce] = useState(0);
  // A re-mount after a tender replacement starts on the tender the fresh
  // intent was minted for (initialMethod); a first mount starts on card.
  const [selectedMethod, setSelectedMethod] = useState(initialMethod || 'card');
  // Initial fallback uses the same two-step rounding as server
  // computeChargeAmount so the customer's first paint matches the
  // PaymentIntent total even if the /update-amount sync fails.
  // Phase 1: PI starts at base amount — surcharge added at /finalize after PM inspection.
  const [displayedBase, setDisplayedBase] = useState(amount);
  const [displayedSurcharge, setDisplayedSurcharge] = useState(0);
  const [displayedTotal, setDisplayedTotal] = useState(amount);
  // Mirror of displayedBase readable inside the Payment Element's change
  // closure, so invalidating a quote can reset the totals to the base.
  const displayedBaseRef = useRef(amount);
  const [syncingAmount, setSyncingAmount] = useState(false);
  const [amountSyncError, setAmountSyncError] = useState(false);
  const selectedMethodRef = useRef(initialMethod || 'card');
  const syncingAmountRef = useRef(false);
  const amountSyncSeqRef = useRef(0);
  // Counts ALL in-flight /update-amount requests, not just the latest sequence.
  // syncingAmountRef must stay true until every overlapping request settles —
  // otherwise an older (out-of-order) request can rewrite the PI's tender after
  // a newer one cleared the flag, racing the ACH confirm lock.
  const pendingSyncCountRef = useRef(0);

  useEffect(() => {
    selectedMethodRef.current = selectedMethod;
  }, [selectedMethod]);

  // Returns a status object so callers that must gate on the tender lock — the
  // ACH submit path — can act deterministically instead of reading async React
  // state. Fire-and-forget callers (method-switch, save-card toggle) ignore it.
  //   { ok: true,  replaced: false, superseded: false } — PI locked to `methodCategory`
  //   { ok: true,  replaced: false, superseded: true  } — locked, but a newer sync took over
  //   { ok: true,  replaced: true  } — a fresh PI was minted; Elements re-mount
  //   { ok: false }                 — lock failed (error already surfaced)
  const syncAmountForMethod = useCallback(async (methodCategory, saveCardOverride, options = {}) => {
    if (!paymentIntentId || !token) return { ok: false };
    const syncSeq = amountSyncSeqRef.current + 1;
    amountSyncSeqRef.current = syncSeq;
    pendingSyncCountRef.current += 1;
    syncingAmountRef.current = true;
    setSyncingAmount(true);
    setAmountSyncError(false);
    try {
      const res = await fetchWithNetworkRetry(`${payUrl(token)}/update-amount`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentIntentId,
          methodCategory,
          saveCard: saveCardOverride !== undefined ? saveCardOverride : !!saveCard,
          // The consent text version this bundle renders beside the
          // save-method checkbox (codex #5434 r1 P1) — the server stamps it
          // on the PaymentIntent and refuses a stale one.
          ...consentAttestation(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Combined balance drift (a sibling invoice changed under the
        // server's locked re-verification): reload to live amounts — same
        // contract as the /setup staleBalance path.
        if (data.staleBalance) {
          window.location.reload();
          return new Promise(() => {});
        }
        // The consent text changed under this tab: refresh prompt, never a
        // silent save under copy the customer did not read.
        if (isConsentVersionStale(data)) throw serverReportedError(data.error || CONSENT_VERSION_STALE_MESSAGE);
        throw serverReportedError(data.error || 'Could not update payment total');
      }
      // The server minted a fresh PaymentIntent for this tender (the old one
      // had an incompatible PaymentMethod attached and couldn't be re-locked).
      // The old clientSecret is now dead, so hand the new one up to the parent
      // and let it re-mount Elements — fetchUpdates against the old secret
      // would fail.
      if (data.replaced && data.clientSecret) {
        onPaymentIntentReplaced?.({
          clientSecret: data.clientSecret,
          paymentIntentId: data.paymentIntentId,
          baseAmount: data.base,
          methodCategory,
          // Authoritative combined verdict rides the replacement too
          // (codex r8 P1) — undefined means an old server, leave as-is.
          ...(Object.prototype.hasOwnProperty.call(data, 'combined') ? { combined: data.combined || null } : {}),
        });
        return { ok: true, replaced: true };
      }
      if (!options.skipFetchUpdates && elementsRef.current?.fetchUpdates) {
        const { error: fetchError } = await elementsRef.current.fetchUpdates();
        if (fetchError) {
          throw new Error(fetchError.message || 'Could not refresh the payment form');
        }
      }
      // A superseding sync (or a tender switch) means this lock is no longer the
      // authoritative one — a later request may still rewrite the PI. Report it
      // (superseded) so the ACH submit path aborts instead of confirming, and
      // skip the now-stale cosmetic amount refresh.
      if (syncSeq !== amountSyncSeqRef.current || selectedMethodRef.current !== methodCategory) {
        return { ok: true, replaced: false, superseded: true };
      }
      setDisplayedBase(data.base);
      displayedBaseRef.current = data.base;
      setDisplayedSurcharge(data.surcharge);
      setDisplayedTotal(data.total);
      // Server-authoritative combined verdict (codex r8 P1): when the
      // update dropped the allocation (kill switch flipped, sibling paid or
      // stopped elsewhere), `combined: null` clears the parent's breakdown
      // so the summary and "Pay securely" header stop showing a total
      // Stripe no longer charges. Absent key = older server, leave as-is.
      if (Object.prototype.hasOwnProperty.call(data, 'combined')) {
        onCombinedUpdate?.(data.combined || null);
      }
      return { ok: true, replaced: false, superseded: false };
    } catch (err) {
      setAmountSyncError(true);
      const methodLabel = methodCategory === 'us_bank_account' ? 'bank-transfer' : 'card';
      setElementError(err.message || `Could not update the ${methodLabel} total. Select another method or try again.`);
      if (!err.serverReported) {
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'update_amount',
          methodCategory,
          paymentIntentId,
        }));
      }
      return { ok: false, replaced: false };
    } finally {
      // Clear the in-flight flag only once EVERY overlapping request has
      // settled, regardless of completion order — a stale older request that
      // resolves after a newer one must not leave the flag falsely clear.
      pendingSyncCountRef.current = Math.max(0, pendingSyncCountRef.current - 1);
      if (pendingSyncCountRef.current === 0) {
        syncingAmountRef.current = false;
        setSyncingAmount(false);
      }
    }
  }, [paymentIntentId, token, saveCard, onPaymentIntentReplaced, onCombinedUpdate]);

  // Re-sync the PI whenever the save-card checkbox toggles — Stripe's
  // mandate wording switches between one-time and recurring on the
  // setup_future_usage change.
  useEffect(() => {
    if (!paymentIntentId) return;
    // A save-card change after Continue produced a quote invalidates that
    // quote: the PaymentIntent's consent stamp no longer matches the choice
    // and the server's /finalize fence would refuse it. Drop back to the
    // review step and sync the intent now (a stamp change replaces it and
    // re-mounts Elements), so the next Continue quotes a consistent session
    // instead of the fence reloading the page (pre-push Codex on #5434).
    if (awaitingConfirm) {
      setAwaitingConfirm(false);
      setQuoteData(null);
    }
    syncAmountForMethod(selectedMethod, !!saveCard);
  }, [saveCard]);

  const syncAmountForMethodRef = useRef(null);
  syncAmountForMethodRef.current = syncAmountForMethod;

  const confirmExpressCheckoutRef = useRef(null);
  confirmExpressCheckoutRef.current = (event) => runInvoiceExpressConfirm(event, {
    token,
    paymentIntentId,
    processingRef,
    stripeRef,
    elementsRef,
    syncingAmountRef,
    syncAmountForMethodRef,
    saveCardRef,
    onSuccessRef,
    setProcessingSync,
    setElementError,
    setAwaitingConfirm,
    setQuoteData,
    redirectReturnUrl,
    reportPaymentError,
    paymentErrorPayload,
  });

  useEffect(() => {
    if (!publishableKey || !clientSecret) return;
    let cancelled = false;
    if (loadFailed) setLoadFailed(false);

    (async () => {
      try {
        const stripe = await getStripe(publishableKey);
        if (cancelled) return;
        stripeRef.current = stripe;

        const elements = stripe.elements({
          clientSecret,
          paymentMethodCreation: 'manual',
          appearance: {
            theme: 'stripe',
            variables: {
              colorPrimary: COLORS.glassNavy,
              // Blend the Element's panels into the PAY_BOX wrapper; the
              // inputs themselves stay white (rules below).
              colorBackground: '#EEF6FF',
              colorText: COLORS.navy,
              colorDanger: COLORS.red,
              fontFamily: DOC_FONT,
              borderRadius: `${RADIUS.input}px`,
              spacingUnit: '4px',
              // Slightly smaller entry text (owner 2026-08-31); 15px keeps
              // the 14px customer-surface floor.
              fontSizeBase: '15px',
            },
            rules: {
              '.Input': {
                border: '1px solid #E2E8F0',
                boxShadow: 'none',
                padding: '12px 14px',
                backgroundColor: '#FFFFFF',
              },
              '.Input:focus': {
                border: `1px solid ${DOC.navyLiteral}`,
                boxShadow: SHADOW.focusRing,
              },
              '.Label': {
                // 13px is banned on customer surfaces — 14 is the doc body size.
                fontSize: `${FS.body}px`,
                fontWeight: `${FW.medium}`,
                color: COLORS.textBody,
              },
              '.Tab': {
                border: '1px solid #E2E8F0',
                borderRadius: `${RADIUS.input}px`,
              },
              '.Tab--selected': {
                borderColor: COLORS.glassNavy,
                backgroundColor: 'rgba(4,57,94,0.08)',
              },
            },
          },
        });

        if (cancelled) return;
        elementsRef.current = elements;

        // ── Express Checkout Element — prominent wallet button
        //
        // Renders Apple Pay / Google Pay as a branded one-tap pill above the
        // card fields when the customer has a wallet set up on their device.
        // Stripe Link stays off (link: 'never') because our card-only intents
        // do not enable Link and Link hides card brand/funding details.
        //
        // Phase 1: no surcharge on Express Checkout (wallets).
        // Confirm runs a preflight /update-amount reset so a failed manual
        // card attempt can never leave a surcharge on the wallet charge.
        const express = elements.create('expressCheckout', {
          buttonTheme: { applePay: 'black', googlePay: 'black' },
          buttonType:  { applePay: 'buy',   googlePay: 'buy' },
          buttonHeight: 52,
          ...EXPRESS_WALLET_OPTIONS,
        });

        express.on('ready', () => {
          if (cancelled) return;
          // Phase 1: No surcharge on Express Checkout (wallets).
          // PI stays at base amount — wallet sheet shows the quoted amount.
        });

        express.on('confirm', async (event) => {
          if (cancelled) return;
          await confirmExpressCheckoutRef.current?.(event);
        });

        if (expressMountRef.current) express.mount(expressMountRef.current);

        // ── Payment Element — manual card + ACH
        //
        // Wallets moved into the Express Checkout Element above, so we
        // hide them here to avoid duplicate wallet buttons. ACH stays in
        // the accordion below.
        // Pre-fill billing details from the invoice's customer record.
        // us_bank_account (ACH) confirmation requires a full name and email;
        // without them Stripe rejects the confirm with "Please provide your
        // full name". Seeding defaultValues means the ACH fields aren't blank
        // by default, while card payments simply ignore the unused name field.
        const billingDetails = {};
        if (customerName) billingDetails.name = customerName;
        if (customerEmail) billingDetails.email = customerEmail;

        const paymentElement = elements.create('payment', {
          layout: {
            type: 'accordion',
            defaultCollapsed: false,
            radios: true,
            spacedAccordionItems: true,
          },
          paymentMethodOrder: ['us_bank_account', 'card'],
          wallets: { applePay: 'never', googlePay: 'never' },
          ...(Object.keys(billingDetails).length ? { defaultValues: { billingDetails } } : {}),
        });

        paymentElement.on('ready', () => { if (!cancelled) setReady(true); });
        paymentElement.on('change', (event) => {
          if (cancelled) return;
          // Clear pending surcharge quote on any element change — the customer
          // may have edited card details, making the old PM stale — and reset
          // the displayed totals derived from it, so the previous card's
          // surcharge and "Total charged" don't linger on screen.
          setAwaitingConfirm(false);
          setQuoteData(null);
          setDisplayedSurcharge(0);
          setDisplayedTotal(displayedBaseRef.current);
          setElementError(event.error?.message || null);
          const nextMethod = event.value?.type || null;
          if (nextMethod && nextMethod !== selectedMethodRef.current) {
            if (nextMethod !== 'us_bank_account') setAmountSyncError(false);
            selectedMethodRef.current = nextMethod;
            setSelectedMethod(nextMethod);
            setAwaitingConfirm(false);
            setQuoteData(null);
            // Shared switch path: withdraws unlocked consent before the
            // sync (see switchMethodAndSyncRef).
            switchMethodAndSyncRef.current(nextMethod);
          }
        });

        paymentElement.mount(mountRef.current);
      } catch (err) {
        if (!cancelled) {
          const message = err.message || 'Failed to initialize payment form';
          setLoadFailed(true);
          onError?.(message);
          reportPaymentError(token, paymentErrorPayload(err, {
            phase: 'payment_form_init',
            methodCategory: selectedMethodRef.current,
            paymentIntentId,
            message,
          }));
        }
      }
    })();

    return () => { cancelled = true; };
  }, [publishableKey, clientSecret, loadNonce]);

  const isCardFamily = selectedMethod !== 'us_bank_account';
  const buttonAmount = displayedTotal;

  // Return URL for redirect tenders (bank auth, wallet handoff): component
  // state does not survive the redirect, so carry the LIVE consent-box
  // state as the pay link's own saveCard param — the page-level
  // redirect-return effect re-derives saveCardDefault from the URL and
  // would otherwise skip the consent POST for a box the customer ticked on
  // an optional link (Codex #2507 round-6 P1). Read through a ref because
  // the Express Checkout confirm handler is registered once on mount and
  // would close over a stale prop. Never cleared when unticked: the server
  // treats a non-opted-in PI's consent POST as a silent no-op.
  const saveCardRef = useRef(saveCard);
  useEffect(() => { saveCardRef.current = saveCard; }, [saveCard]);
  // Same stale-closure hazard for the success callback: the parent's
  // handlePaymentSuccess closes over its own saveCard state, and the
  // Express Checkout confirm handler captured the mount-time copy — a box
  // ticked after mount never reached POST /consent. Always call the latest.
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => { onSuccessRef.current = onSuccess; }, [onSuccess]);
  const redirectReturnUrl = () => {
    if (!saveCardRef.current) return window.location.href;
    const url = new URL(window.location.href);
    url.searchParams.set('saveCard', '1');
    return url.toString();
  };

  // Consent to one authorization is not consent to the other (card vs
  // NACHA/Reg E) — EVERY method-switch path withdraws an unlocked opt-in
  // SYNCHRONOUSLY and syncs Stripe with the withdrawn value, so the PI is
  // never updated with the stale saveCard and a wallet confirm can't ride
  // a flag the customer no longer sees checked (Codex P1 on #3686, rounds
  // 6–7: the tile buttons AND Stripe's own Payment Element tabs). Held in
  // a ref so the Element's mount-time change handler always calls the
  // latest copy (same stale-closure hazard as onSuccessRef above).
  const switchMethodAndSyncRef = useRef(null);
  switchMethodAndSyncRef.current = (nextMethod) => {
    const nextSaveCard = saveCardLocked ? !!saveCardRef.current : false;
    if (!saveCardLocked && saveCardRef.current) onSaveCardChange?.(false);
    syncAmountForMethod(nextMethod, nextSaveCard);
  };

  const selectPaymentMethod = (methodCategory) => {
    if (!ready || processing || syncingAmount || syncingAmountRef.current || methodCategory === selectedMethod) return;
    // Clear any pending card quote when switching methods
    setAwaitingConfirm(false);
    setQuoteData(null);
    selectedMethodRef.current = methodCategory;
    setSelectedMethod(methodCategory);
    switchMethodAndSyncRef.current(methodCategory);
  };

  // Two-step surcharge disclosure: createPaymentMethod → quote → confirm → finalize.
  // ACH payments skip the quote step and go straight to confirmPayment.
  const [quoteData, setQuoteData] = useState(null);
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);

  // Display the surcharge percent derived from the authoritative rate — the
  // server quote's rateBps when a quote exists, else the cardSurchargeRate prop,
  // else the client default — so the disclosure never drifts from what is
  // actually charged.
  const surchargeRatePct = (() => {
    const bps = Number(quoteData?.rateBps);
    if (Number.isFinite(bps) && bps > 0) return bps / 100;
    const rate = Number(cardSurchargeRate);
    if (Number.isFinite(rate) && rate > 0) return rate * 100;
    return DEFAULT_CARD_SURCHARGE_RATE * 100;
  })();
  const pct = Number(surchargeRatePct.toFixed(2)).toString();

  const handleSubmit = async () => {
    if (!stripeRef.current || !elementsRef.current || processing || processingRef.current) return;
    setProcessingSync(true);
    setElementError(null);
    setShowManualEntryHint(false);

    // ACH: use the existing confirmPayment flow (no surcharge)
    if (selectedMethodRef.current === 'us_bank_account') {
      // The invoice PaymentIntent is locked to ONE tender family server-side,
      // and reusing an open intent on a pay-page reload resets it to card-only.
      // If we confirm a bank PaymentMethod against a still-card-only intent,
      // Stripe rejects it ("The PaymentMethod provided (us_bank_account) is not
      // allowed for this PaymentIntent") — the silent failure customers hit.
      // Re-lock the intent to us_bank_account and wait for it before confirming.
      try {
        // Let any in-flight tender sync settle so we re-lock from a known state.
        for (let i = 0; i < 100 && syncingAmountRef.current; i += 1) {
          await new Promise((resolve) => { setTimeout(resolve, 50); });
        }
        // Still running after the wait: a slow prior /update-amount could land
        // AFTER our bank lock but BEFORE confirmPayment and relock the PI to
        // card, recreating the very failure we're closing. Abort and let the
        // customer retry from a settled state rather than confirm into a race.
        if (syncingAmountRef.current) {
          setElementError('Still updating your payment — please try again in a moment.');
          setProcessingSync(false);
          return;
        }
        const lock = await syncAmountForMethod('us_bank_account');
        if (!lock || !lock.ok) {
          // syncAmountForMethod already surfaced the error to the customer.
          setProcessingSync(false);
          return;
        }
        if (lock.replaced) {
          // A fresh PI was minted; Elements re-mount and the customer submits
          // again cleanly — don't confirm against the dead intent.
          setProcessingSync(false);
          return;
        }
        if (lock.superseded || syncingAmountRef.current || selectedMethodRef.current !== 'us_bank_account') {
          // Our lock was superseded by a newer sync, a sync is still in flight,
          // or the tender changed mid-submit — any of these can rewrite the PI
          // before confirm. Abort and let the customer retry from a settled state.
          setElementError('Still updating your payment — please try again in a moment.');
          setProcessingSync(false);
          return;
        }
      } catch (lockErr) {
        setElementError(lockErr.message || 'Could not prepare the bank payment. Please try again.');
        reportPaymentError(token, paymentErrorPayload(lockErr, {
          phase: 'ach_tender_lock',
          methodCategory: 'us_bank_account',
          paymentIntentId,
        }));
        setProcessingSync(false);
        return;
      }
      try {
        const { error, paymentIntent: pi } = await stripeRef.current.confirmPayment({
          elements: elementsRef.current,
          confirmParams: { return_url: redirectReturnUrl() },
          redirect: 'if_required',
        });
        if (error) {
          setElementError(error.message);
          if (isInstantLinkFailure(error)) setShowManualEntryHint(true);
          reportPaymentError(token, paymentErrorPayload(error, {
            phase: 'stripe_confirm',
            methodCategory: 'us_bank_account',
            paymentIntentId,
          }));
          setProcessingSync(false);
          return;
        }
        if (pi && (pi.status === 'succeeded' || pi.status === 'processing')) onSuccess?.(pi, 'us_bank_account');
        else if (pi?.status === 'requires_action') {
          // Manual account entry falls back to micro-deposit verification: the
          // PI parks in requires_action until the customer confirms the
          // deposit(s), so this is NOT an error and NOT a success — hand the
          // page the same "verify your bank" state a revisit gets from the
          // server's 409, with the verification detail Stripe just returned.
          // (This dead-ended as a bare "Additional verification required."
          // element error before — hit by a real customer payment, 2026-08.)
          if (pi.next_action?.type === 'verify_with_microdeposits') {
            onBankVerificationPending?.(pi.next_action.verify_with_microdeposits || {});
            return;
          }
          setElementError('Additional verification required.');
          setProcessingSync(false);
        }
        else onSuccess?.(pi, 'us_bank_account');
      } catch (err) {
        setElementError(err.message || 'Payment failed');
        if (isInstantLinkFailure(err)) setShowManualEntryHint(true);
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'stripe_confirm',
          methodCategory: 'us_bank_account',
          paymentIntentId,
        }));
        setProcessingSync(false);
      }
      return;
    }

    // Card: Step 1 — create PaymentMethod from Elements, then get surcharge quote
    try {
      const { error: submitError } = await elementsRef.current.submit();
      if (submitError) {
        setElementError(submitError.message);
        reportPaymentError(token, paymentErrorPayload(submitError, {
          phase: 'payment_form_submit',
          methodCategory: selectedMethodRef.current,
          paymentIntentId,
        }));
        setProcessingSync(false);
        return;
      }

      const { error: pmError, paymentMethod } = await stripeRef.current.createPaymentMethod({ elements: elementsRef.current });
      if (pmError) {
        setElementError(pmError.message);
        reportPaymentError(token, paymentErrorPayload(pmError, {
          phase: 'payment_method_create',
          methodCategory: selectedMethodRef.current,
          paymentIntentId,
        }));
        setProcessingSync(false);
        return;
      }

      const quoteRes = await fetchWithNetworkRetry(`${payUrl(token)}/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentMethodId: paymentMethod.id }),
      });
      const quote = await quoteRes.json().catch(() => ({}));
      if (!quoteRes.ok) {
        return handleStaleOrThrowPayPhaseError(quote, quote.error || 'Could not get surcharge quote');
      }

      // Show the surcharge confirmation UI
      setDisplayedBase(quote.base);
      displayedBaseRef.current = quote.base;
      setDisplayedSurcharge(quote.surcharge);
      setDisplayedTotal(quote.total);
      setQuoteData({ ...quote, paymentMethodId: paymentMethod.id });
      setAwaitingConfirm(true);
      setProcessingSync(false);
    } catch (err) {
      setElementError(err.message || 'Payment failed');
      if (!err.serverReported) {
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'quote',
          methodCategory: selectedMethodRef.current,
          paymentIntentId,
        }));
      }
      setProcessingSync(false);
    }
  };

  const handleFinalizePayment = async () => {
    if (!quoteData || processing || processingRef.current) return;
    setProcessingSync(true);
    setElementError(null);

    try {
      const finalRes = await fetch(`${payUrl(token)}/finalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quoteToken: quoteData.quoteToken, saveCard: !!saveCard, ...consentAttestation() }),
      });
      const result = await finalRes.json().catch(() => ({}));
      if (!finalRes.ok) {
        // The server's consent-stamp fence (or combined-balance drift / pending promo):
        // the PaymentIntent no longer matches this tab's session — reload to a
        // fresh /setup instead of re-quoting into the same 409 (codex #5434 r7 P2).
        return handleStaleOrThrowPayPhaseError(
          result,
          result.error || (isConsentVersionStale(result) ? CONSENT_VERSION_STALE_MESSAGE : 'Payment failed'),
        );
      }

      if (result.requiresAction && result.clientSecret) {
        const { error: actionError, paymentIntent: actionPI } = await stripeRef.current.handleNextAction({ clientSecret: result.clientSecret });
        if (actionError) {
          setElementError(actionError.message);
          reportPaymentError(token, paymentErrorPayload(actionError, {
            phase: 'next_action',
            methodCategory: selectedMethodRef.current,
            paymentIntentId: result.paymentIntentId || paymentIntentId,
          }));
          setProcessingSync(false);
          return;
        }
        if (actionPI && (actionPI.status === 'succeeded' || actionPI.status === 'processing')) {
          onSuccess?.({ id: actionPI.id, status: actionPI.status, payment_method: actionPI.payment_method }, selectedMethodRef.current);
          return;
        }
        const statusMessage = 'Payment could not be completed. Please try again.';
        setElementError(statusMessage);
        reportPaymentError(token, {
          phase: 'payment_status',
          methodCategory: selectedMethodRef.current,
          paymentIntentId: result.paymentIntentId || paymentIntentId,
          message: `${statusMessage} Stripe status: ${actionPI?.status || 'unknown'}`,
        });
        setProcessingSync(false);
        return;
      }

      if (result.status === 'succeeded' || result.status === 'processing') {
        onSuccess?.({ id: result.paymentIntentId, status: result.status, payment_method: result.paymentMethodId }, selectedMethodRef.current);
      } else {
        const statusMessage = 'Payment was not completed. Please try again or use a different payment method.';
        setElementError(statusMessage);
        reportPaymentError(token, {
          phase: 'payment_status',
          methodCategory: selectedMethodRef.current,
          paymentIntentId: result.paymentIntentId || paymentIntentId,
          message: `${statusMessage} Stripe status: ${result.status || 'unknown'}`,
        });
        setProcessingSync(false);
        setAwaitingConfirm(false);
        setQuoteData(null);
      }
    } catch (err) {
      setElementError(err.message || 'Payment failed');
      if (!err.serverReported) {
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'finalize',
          methodCategory: selectedMethodRef.current,
          paymentIntentId,
        }));
      }
      setProcessingSync(false);
      setAwaitingConfirm(false);
      setQuoteData(null);
    }
  };

  const disabled = !ready || processing || syncingAmount || amountSyncError;
  const methodControlsDisabled = !ready || processing || syncingAmount;
  const showReviewTotals = isCardFamily
    && (displayedSurcharge > 0 || (quoteData && quoteData.funding !== 'credit'));
  const methodOptions = [
    // Bank first (owner 2026-11-01). The initial selection stays card: the
    // invoice PaymentIntent is minted card-locked.
    { value: 'us_bank_account', title: 'Bank account', detail: 'No added fee', icon: 'building' },
    { value: 'card', title: 'Card or wallet', detail: `Up to ${pct}% credit card surcharge`, icon: 'card' },
  ];

  if (loadFailed) {
    return (
      <div style={{
        display: 'grid',
        gap: SP.sm,
        padding: SP.md,
        borderRadius: RADIUS.input,
        background: '#FFF7ED',
        border: '1px solid #FED7AA',
        textAlign: 'center',
      }}>
        <div style={{ fontSize: FS.body, lineHeight: LH.body, color: DOC.ink }}>
          We couldn’t load the secure payment form. This is usually a brief network hiccup.
        </div>
        <button
          type="button"
          data-glass-accent=""
          data-glass-size="primary"
          onClick={() => { onError?.(null); setLoadFailed(false); setLoadNonce((n) => n + 1); }}
          style={{
            justifySelf: 'center',
            padding: '10px 20px',
            borderRadius: RADIUS.input,
            border: 'none',
            background: DOC.brand,
            color: '#fff',
            fontSize: FS.body,
            fontWeight: FW.medium,
            cursor: 'pointer',
          }}
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: SP.md }}>
      {/* Surcharge info box removed (owner 2026-08-31) — the method tile
          and the consent's authorization text carry the surcharge terms. */}

      <div>
        <div style={{ ...eyebrow, marginBottom: SP.xs }}>
          Payment method
        </div>
        <div role="group" aria-label="Payment method" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: SP.sm }}>
          {methodOptions.map((method) => {
            const active = selectedMethod === method.value;
            return (
              <button
                key={method.value}
                type="button"
                aria-pressed={active}
                onClick={() => selectPaymentMethod(method.value)}
                disabled={methodControlsDisabled}
                {...(active ? {} : { 'data-glass': 'chip' })}
                style={{
                  // Segment control — deliberately NOT docButton (different
                  // anatomy: icon tile + two-line label, aria-pressed state).
                  minHeight: 92,
                  borderRadius: RADIUS.input,
                  border: `1px solid ${active ? DOC.navyLiteral : '#BFE4F8'}`,
                  background: active ? DOC.soft : '#EEF6FF',
                  color: DOC.ink,
                  padding: SP.sm,
                  textAlign: 'center',
                  cursor: methodControlsDisabled ? 'not-allowed' : 'pointer',
                  opacity: methodControlsDisabled ? 0.72 : 1,
                  // Selected ring stays brand-blue (#009CDE @ 13%) — a distinct
                  // selected-state wash, not the navy focus ring.
                  boxShadow: active ? '0 0 0 3px rgba(0,156,222,0.13)' : 'none',
                  // Icon above the label (owner 2026-08-31 — stacked tiles).
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: SP.xs,
                }}
              >
                <span {...(active ? { 'data-glass': 'soft' } : { 'data-glass-clear': '' })} style={{
                  width: 34,
                  height: 34,
                  borderRadius: RADIUS.input,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  background: active ? DOC.surface : CUSTOMER_SURFACE.page,
                  border: `1px solid ${CUSTOMER_SURFACE.border}`,
                  color: active ? DOC.navyLiteral : DOC.muted,
                }}>
                  <Icon name={method.icon} size={17} strokeWidth={2} />
                </span>
                <span style={{ minWidth: 0, textAlign: 'center' }}>
                  {/* FW.bold, not heavy — 800 is display/eyebrow-only per
                      the type scale; 14px labels take 700. */}
                  <span style={{ display: 'block', fontWeight: FW.bold, fontSize: FS.body, marginBottom: SP.xxs }}>
                    {method.title}
                  </span>
                  <span style={{ display: 'block', fontSize: FS.body, color: DOC.muted, lineHeight: LH.snug }}>
                    {method.detail}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {isCardFamily && (
        <p
          data-testid="card-surcharge-pre-disclosure"
          style={{ margin: 0, fontSize: FS.body, lineHeight: LH.body, color: DOC.muted }}
        >
          Up to {pct}% credit card surcharge when entered directly — no fee for debit, prepaid, Apple Pay, Google Pay, or bank account.
        </p>
      )}

      {/* Express wallet button (Apple Pay / Google Pay) —
          Stripe only renders one on browser + device combos where the
          customer actually has a wallet set up, so this div will be
          empty for most desktop Chrome users without a Google Pay card
          on file. That's the Stripe-recommended behavior. */}
      <div ref={expressMountRef} data-testid="stripe-express-mount" style={{ display: isCardFamily ? 'block' : 'none' }} />
      <div ref={mountRef} data-testid="stripe-payment-mount" style={{ minHeight: 90, padding: SP.md, ...PAY_BOX }} />

      {/* Save-payment-method opt-in. methodType drives both the headline
          and the authorization copy (ACH variant satisfies NACHA/Reg E,
          card variant covers card-network + TILA disclosures). Hidden for
          third-party-billed invoices: the AP contact paying is not the
          account holder, so we never offer to save their method on the
          homeowner's account (the server refuses it regardless). */}
      {!thirdPartyBilled && (
        <div>
          <SaveCardConsent
            checked={!!saveCard}
            locked={saveCardLocked}
            // No toggle while a charge or an intent sync is in flight — the
            // save choice would diverge from the intent's consent stamp
            // (Sonnet fallback audit on #5434).
            disabled={processing || syncingAmount}
            collapsible
            style={PAY_BOX}
            headline={saveCardLocked
              ? 'Payment method on file — required for recurring service'
              : undefined}
            onChange={(v) => onSaveCardChange?.(v)}
            methodType={selectedMethod}
          />
        </div>
      )}

      {/* Totals box renders only when it says something the Pay button
          doesn't — a surcharge or funding breakdown. A bare
          "Invoice total / Total charged" pair repeated the same figure
          twice right above a button that states it again (owner
          2026-08-31: the price appeared 6-7 times on one page). */}
      {/* Persistent polite live region: the surcharge / funding quote appears here after "Continue", so it is announced (F0276). */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        id="pay-review-totals"
        // Empty until a quote exists: taken out of the grid flow (absolute,
        // 1px, clipped) so it adds no row/gap before the Pay button; it
        // becomes a normal grid item the moment the totals render.
        style={showReviewTotals
          ? undefined
          : { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}
      >
      {showReviewTotals && (
      <div data-glass="soft" style={{
        padding: SP.md,
        borderRadius: RADIUS.input,
        background: CUSTOMER_SURFACE.page,
        border: `1px solid ${CUSTOMER_SURFACE.border}`,
        fontFamily: DOC_FONT,
        fontSize: FS.body,
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
          <span style={{ color: DOC.muted, fontFamily: DOC_FONT }}>
            Invoice total
          </span>
          <span style={{ color: DOC.ink }}>{fmtCurrency(displayedBase)}</span>
        </div>
        {displayedSurcharge > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
            <span style={{ color: DOC.muted, fontFamily: DOC_FONT }}>
              Credit card surcharge ({pct}%)
            </span>
            <span style={{ color: DOC.ink }}>+ {fmtCurrency(displayedSurcharge)}</span>
          </div>
        )}
        {displayedSurcharge > 0 && (
          <div data-testid="card-surcharge-notice" style={{ color: DOC.muted, fontFamily: DOC_FONT, fontSize: FS.body, lineHeight: LH.snug, marginBottom: 6 }}>
            {CARD_SURCHARGE_NOTICE}
          </div>
        )}
        {quoteData && quoteData.funding !== 'credit' && (
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
            <span style={{ color: DOC.muted, fontFamily: DOC_FONT }}>
              No card surcharge ({quoteData.funding || 'debit'} card)
            </span>
            <span style={{ color: DOC.ink }}>$0.00</span>
          </div>
        )}
        <div style={{
          display: 'flex', justifyContent: 'space-between',
          paddingTop: 12, marginTop: SP.xs, borderTop: `1px solid ${DOC.border}`,
          fontWeight: FW.bold, color: DOC.ink,
        }}>
          <span style={{ fontFamily: DOC_FONT }}>
            {isCardFamily ? 'Total charged' : 'Total (bank transfer)'}
          </span>
          <span>{fmtCurrency(buttonAmount)}</span>
        </div>
      </div>
      )}
      </div>

      {elementError && (
        <div role="alert" style={{
          background: 'rgba(200,16,46,0.06)',
          border: `1px solid ${DOC.danger}`,
          borderRadius: RADIUS.input,
          padding: '12px 16px',
          fontSize: FS.body,
          color: DOC.danger,
        }}>
          {elementError}
        </div>
      )}

      {/* Bank help line (owner 2026-11-24, "build it"): shown as soon as Bank
          account is picked, not only after a failed link. A customer whose
          bank sign-in will not work closes Stripe's window before Pay and
          never saw the old after-failure hint. */}
      {!isCardFamily && (
        <div data-testid="bank-manual-entry-help" style={{
          background: 'var(--surface-subtle, rgba(0,0,0,0.03))',
          border: `1px solid ${showManualEntryHint ? DOC.navyLiteral : DOC.border}`,
          borderRadius: RADIUS.input,
          padding: '12px 16px',
          fontSize: FS.body,
          lineHeight: LH.body,
          color: DOC.ink,
        }}>
          <strong>{showManualEntryHint ? 'Trouble linking your bank?' : 'Can’t sign in to your bank?'}</strong>{' '}
          Some banks don't support instant linking. In the bank window, choose{' '}
          <strong>“Enter bank details manually”</strong> and type your routing and account
          number, then press Pay. Stripe then sends {microdepositSavedPhrases(null).deposits} in
          1–2 business days to verify your account, and bank payments have no added fee.
        </div>
      )}

      <BrandButton variant="primary" fullWidth onClick={awaitingConfirm ? handleFinalizePayment : handleSubmit} disabled={disabled} aria-describedby="pay-review-totals">
        {processing
          ? 'Processing…'
          : !ready
            ? 'Loading payment form…'
            : syncingAmount
              ? 'Updating total…'
              : amountSyncError
                ? 'Update total to continue'
                : awaitingConfirm
                  ? `Confirm & Pay ${fmtCurrency(displayedTotal)}`
                  : isCardFamily
                    ? 'Continue to review'
                    : `Pay ${fmtCurrency(buttonAmount)}`}
      </BrandButton>

      <div style={{
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        gap: SP.xs,
        fontSize: FS.body,
        color: DOC.muted,
      }}>
        <Icon name="lock" size={14} strokeWidth={2} />
        <span>256-bit encrypted · Processed by Stripe</span>
      </div>
    </div>
  );
}

// ── Covered-by-credit method capture ───────────────────────────────
// Account credit fully paid a required-save invoice, so no PaymentIntent
// exists and the normal save-card path never runs — this compact form
// confirms the SetupIntent /setup minted and persists the method via
// /setup-complete. Money is already settled; the consent box renders
// locked exactly like every required save.
function SetupMethodForm({ publishableKey, clientSecret, setupIntentId, token, onDone, onBankPending, onAchBlocked }) {
  const mountRef = useRef(null);
  const stripeRef = useRef(null);
  const elementsRef = useRef(null);
  const [ready, setReady] = useState(false);
  const [processing, setProcessing] = useState(false);
  // Synchronous mirror of `processing` — same double-tap reasoning as
  // PaymentForm's processingRef above.
  const processingRef = useRef(false);
  const setProcessingSync = (value) => {
    processingRef.current = value;
    setProcessing(value);
  };
  const [formError, setFormError] = useState(null);
  const [methodType, setMethodType] = useState('card');

  useEffect(() => {
    if (!publishableKey || !clientSecret) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const stripe = await getStripe(publishableKey);
        if (cancelled) return;
        stripeRef.current = stripe;
        const elements = stripe.elements({
          clientSecret,
          appearance: {
            theme: 'stripe',
            variables: {
              colorPrimary: COLORS.glassNavy,
              colorBackground: '#EEF6FF',
              colorText: COLORS.navy,
              colorDanger: COLORS.red,
              fontFamily: DOC_FONT,
              borderRadius: `${RADIUS.input}px`,
              fontSizeBase: '15px',
            },
            rules: {
              '.Input': { backgroundColor: '#FFFFFF' },
            },
          },
        });
        if (cancelled) return;
        elementsRef.current = elements;
        const payment = elements.create('payment');
        payment.on('ready', () => { if (!cancelled) setReady(true); });
        payment.on('change', (e) => {
          if (!cancelled) setMethodType(e?.value?.type === 'us_bank_account' ? 'us_bank_account' : 'card');
        });
        if (mountRef.current) payment.mount(mountRef.current);
      } catch (err) {
        if (!cancelled) setFormError(err.message || 'Could not load the payment form');
      }
    })();
    return () => { cancelled = true; };
  }, [publishableKey, clientSecret]);

  const submit = async () => {
    if (!stripeRef.current || !elementsRef.current || processing || processingRef.current) return;
    setProcessingSync(true);
    setFormError(null);
    try {
      // redirect:'if_required' — a 3DS/bank-auth redirect returns to this
      // page with setup_intent params (handled by the page-level return
      // effect; the setup_intent.succeeded webhook is the backstop when
      // the browser never comes back).
      const { error: confirmError, setupIntent } = await stripeRef.current.confirmSetup({
        elements: elementsRef.current,
        confirmParams: { return_url: window.location.href },
        redirect: 'if_required',
      });
      if (confirmError) throw new Error(confirmError.message || 'Could not save the payment method');
      // ACH micro-deposit verification finishes days later — the webhook
      // completes enrollment then; show the pending guidance now.
      if (setupIntent && setupIntent.status !== 'succeeded') {
        onBankPending?.(setupIntent.next_action?.verify_with_microdeposits || null);
        return;
      }
      const res = await fetch(`${payUrl(token)}/setup-complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ setupIntentId, ...consentAttestation() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body.microdepositPending) { onBankPending?.(); return; }
        // The bank method saved but enrollment was refused (ACH state
        // unhealthy) — this SetupIntent already succeeded and can't be
        // re-confirmed, so restart capture: the fresh mint is card-only
        // while the bank state is unhealthy (Codex #2507 round-8).
        if (body.enrollReason === 'ach_blocked') { onAchBlocked?.(body.error); return; }
        throw new Error(body.error || 'Could not save the payment method');
      }
      onDone?.(body);
    } catch (err) {
      setFormError(err.message || 'Could not save the payment method');
      setProcessingSync(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: SP.md }}>
      <div ref={mountRef} style={{ minHeight: 90, padding: SP.md, ...PAY_BOX }} />
      <SaveCardConsent
        checked
        locked
        collapsible
        style={PAY_BOX}
        headline="Payment method on file — required for recurring service"
        onChange={() => {}}
        methodType={methodType}
      />
      {formError && (
        <div role="alert" style={{
          background: 'rgba(200,16,46,0.06)',
          border: `1px solid ${DOC.danger}`,
          borderRadius: RADIUS.input,
          padding: '12px 12px',
          fontSize: FS.body,
          color: DOC.danger,
        }}>
          {formError}
        </div>
      )}
      <button
        type="button"
        data-glass-accent=""
        data-glass-size="primary"
        onClick={submit}
        disabled={!ready || processing}
        style={{
          ...docButton('primary'),
          fontSize: FS.lead,
          cursor: !ready || processing ? 'default' : 'pointer',
          opacity: !ready || processing ? 0.6 : 1,
        }}
      >
        {processing ? 'Saving…' : 'Save payment method'}
      </button>
    </div>
  );
}

// ── Main /pay/:token V2 page ───────────────────────────────────────
export default function PayPageV2() {
  // Full liquid-glass scene (owner 2026-07-09 — the quiet 'pro' wash is
  // retired; the pay lane renders the same scene as every glass surface).
  // Native data-glass markup — no classify() walker on this page.
  useGlassSurface(true);
  useNoIndexMeta();
  usePageTitle('Pay Invoice | Waves Pest Control');
  const { token } = useParams();
  // Key by token so navigating from invoice A to invoice B unmounts A's entire
  // payment tree (dropping stripeSetup, setupCapture, refs, and late callbacks).
  return <PayPageV2Inner key={token} token={token} />;
}

function PayPageV2Inner({ token }) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const rawNavigate = useNavigate();
  const navigate = useCallback((...args) => {
    if (mountedRef.current) rawNavigate(...args);
  }, [rawNavigate]);
  const location = useLocation();
  const urlSaveRequiredHint = shouldRequireSaveCard(location.search);
  const saveCardDefault = shouldDefaultSaveCard(location.search) || urlSaveRequiredHint;
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [paymentState, setPaymentState] = useState('idle');
  const [paymentError, setPaymentError] = useState(null);
  const [stripeSetup, setStripeSetup] = useState(null);
  const [bankFormReady, setBankFormReady] = useState(false);
  // The promo code's outcome as /setup reports it (GATE_PAY_PROMO_CODE);
  // undefined until a setup answers with one.
  const [promoVerdict, setPromoVerdict] = useState(undefined);
  // Set when /setup reports an in-flight payment (409 + inProgress) — most often
  // an ACH bank debit still `processing`. We render a self-contained "bank
  // payment processing" state here rather than navigating to /receipt, whose
  // processing copy is driven only by local invoice/payment rows that can lag
  // the webhook on a fresh return (the customer would otherwise see a neutral
  // receipt). This flag comes from the server's live PI read, so it's accurate
  // even before the local rows catch up.
  const [bankProcessing, setBankProcessing] = useState(false);
  // A bank payment is in flight (above), but specifically an ACH micro-deposit
  // verification the customer has NOT finished — so the "processing" copy would
  // wrongly imply there's nothing left to do. When set, the same in-flight panel
  // shows verification guidance instead.
  const [microdepositVerifying, setMicrodepositVerifying] = useState(false);
  // Verification specifics from Stripe's live PI read (server 409 payload on a
  // revisit, or the confirmPayment result's next_action on a fresh submit):
  // { microdepositType: 'descriptor_code'|'amounts', hostedVerificationUrl,
  //   arrivalDate (unix secs) }. Null when unknown — the panel falls back to
  // generic copy, so a missing detail can never block the state itself.
  const [microdepositDetail, setMicrodepositDetail] = useState(null);
  // An off-session saved-method attempt owns the invoice fence. This is not an
  // ACH-processing signal: the attempt can still decline/release, so show a
  // distinct wait-and-refresh state instead of claiming a bank debit is moving.
  const [savedCardAttemptPending, setSavedCardAttemptPending] = useState(false);
  // Account credit fully covered a REQUIRED-SAVE invoice: money is settled,
  // but the plan still needs a payment method on file (no PI was minted, so
  // the normal save-card path never ran). invoice.captureNeeded (from the
  // GET or the /setup response) drives a mint of the capture SetupIntent
  // via POST /capture-setup — re-derived on every load so the step is
  // resumable across reloads, mint failures, and Stripe redirects.
  // States: null | {status:'minting'} | {status:'mint-error',message} |
  // {status:'ready',clientSecret,setupIntentId,publishableKey} |
  // {status:'done'} | {status:'bank-pending'}
  const [setupCapture, setSetupCapture] = useState(null);
  // Guards POST /setup to once per (token, saveCard): the partial-credit display
  // sync below mutates `data`, which would otherwise re-run the setup effect and
  // re-POST /setup — churning the just-minted PaymentIntent (the second call sees
  // it as requires_payment_method and the stale-PI triage cancels/replaces it).
  const setupPostedRef = useRef(null);
  // One reconcile GET per (token, saveCard) after an ambiguous setup failure
  // — see the 400/409 branch in the setup catch below.
  const setupReconcileRef = useRef(null);
  const [saveCard, setSaveCard] = useState(saveCardDefault);
  // Server-authoritative requirement (invoice.saveRequired from the GET);
  // the URL param only pre-locks the box before data arrives so it never
  // flashes unlocked. Once the server says required, force the state on —
  // the pay endpoints enforce it server-side anyway.
  const saveCardRequired = data?.invoice?.saveRequired ?? urlSaveRequiredHint;
  useEffect(() => {
    if (data?.invoice?.saveRequired) setSaveCard(true);
  }, [data?.invoice?.saveRequired]);

  useEffect(() => {
    // Abort on unmount/token change so a slow response can't setState against
    // an unmounted page (or land stale data under a different token).
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchWithNetworkRetry(`${payUrl(token)}`, { signal: controller.signal })
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          const loadError = new Error(body.error || (r.status === 404 ? 'Invoice not found' : 'Failed to load'));
          loadError.status = r.status;
          loadError.reconciliationRequired = r.status === 409 && body.reconciliationRequired === true;
          throw loadError;
        }
        return r.json();
      })
      .then((d) => { if (!controller.signal.aborted) { setData(d); setLoading(false); } })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError({
            message: e.message,
            status: e.status,
            reconciliationRequired: e.reconciliationRequired === true,
          });
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [token, loadAttempt]);

  // Stripe redirect return (3DS, bank redirect).
  //
  // We deliberately do NOT special-case `redirect_status=processing` here: the
  // URL param can't be trusted (a bookmarked/stale return), and the browser can
  // arrive before the webhook flips invoices.status, so jumping straight to the
  // receipt would race into its neutral state. The ACH-return case is instead
  // handled server-authoritatively by the /setup effect below — its 409 carries
  // an `inProgress` flag (set only when Stripe confirms the PI is actually
  // processing/succeeded), and only then do we route to the receipt.
  //
  // Two save-related jobs happen here (Codex #2507 P1 round-3):
  //  - setup_intent params = a covered-by-credit CAPTURE return — complete it
  //    server-side (/setup-complete verifies the SI; the webhook is the
  //    backstop if this never runs) and never bounce to a receipt that
  //    doesn't exist for credit coverage.
  //  - a save-card PAYMENT redirect (bank auth / 3DS) unloaded the page
  //    before the normal post-confirm consent POST — fire it now with an
  //    empty body (the server derives the method from the invoice's own
  //    PaymentIntent and fails closed when save wasn't opted in).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const redirectStatus = params.get('redirect_status');
    const returnedSetupIntentId = params.get('setup_intent');
    if (returnedSetupIntentId) {
      window.history.replaceState({}, '', window.location.pathname);
      if (redirectStatus === 'succeeded') {
        fetch(`${payUrl(token)}/setup-complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ setupIntentId: returnedSetupIntentId, ...consentAttestation() }),
        })
          .then(async (r) => {
            const body = await r.json().catch(() => ({}));
            if (r.ok) {
              // settled:false = the held credit no longer fully covers —
              // the invoice is still payable; re-derive real state instead
              // of showing "covered, nothing due".
              if (body?.settled === false) {
                window.location.replace(window.location.pathname);
                return;
              }
              setSetupCapture({ status: 'done' });
              setData((prev) => (prev?.invoice ? { ...prev, invoice: { ...prev.invoice, captureNeeded: false } } : prev));
            } else {
              setSetupCapture(body.microdepositPending ? { status: 'bank-pending' } : { status: 'minting' });
            }
          })
          .catch(() => setSetupCapture({ status: 'minting' }));
      } else {
        // Failed/abandoned setup return — restart capture (state re-derives
        // from the GET's captureNeeded either way).
        setSetupCapture({ status: 'minting' });
      }
      return;
    }
    if (redirectStatus === 'succeeded') {
      const finish = (consentFailed) => navigate(
        `/receipt/${token}${consentFailed ? '?fresh=1&consent_failed=1' : '?fresh=1'}`,
        { replace: true },
      );
      // Save flows post consent; a plain one-time redirect goes straight
      // to the receipt (no false consent_failed banner on a payment that
      // never involved saving). The gate is URL-first but SERVER-decided
      // (Codex #2507 round-6 P1): the confirm return_url carries the live
      // box state as saveCard=1, so saveCardDefault covers ticked flows —
      // but a required-save invoice opened from a bare /pay/:token (old
      // link, stripped params) has nothing in the URL, so before skipping
      // we ask the GET payload's own invoice.saveRequired. Unknown (GET
      // unreachable) reads as a save flow: the consent POST is a silent
      // no-op on a non-opted-in PI, so guessing wrong costs one request.
      // The POST is AWAITED with one retry, mirroring the normal
      // post-confirm path (round-5 P1): webhook enrollment is
      // consent-gated, so a dropped consent here would defer Auto Pay
      // forever with no signal — a persistent failure flags
      // consent_failed on the receipt instead.
      const postConsent = () => fetch(`${payUrl(token)}/consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(consentAttestation()),
      });
      (async () => {
        let saveFlow = saveCardDefault;
        if (!saveFlow) {
          try {
            const r = await fetch(`${payUrl(token)}`);
            const d = r.ok ? await r.json() : null;
            saveFlow = d ? !!d.invoice?.saveRequired : true;
          } catch { saveFlow = true; }
        }
        if (!saveFlow) { finish(false); return; }
        try {
          let res = await postConsent();
          if (!res.ok) {
            await new Promise((r) => setTimeout(r, 800));
            res = await postConsent();
          }
          finish(!res.ok);
        } catch {
          finish(true);
        }
      })();
    }
  }, [navigate, token]);

  // Promote "capture needed, nothing started" → the minting state. Entry
  // points: the /setup response and a fresh GET (reload / redirect return).
  useEffect(() => {
    if (data?.invoice?.status === 'prepaid' && data?.invoice?.captureNeeded && !setupCapture) {
      setSetupCapture({ status: 'minting' });
    }
  }, [data?.invoice?.status, data?.invoice?.captureNeeded, setupCapture]);

  // Mint the covered-by-credit capture SetupIntent — fires exactly once per
  // entry into the 'minting' state (explicit retry re-enters it). The mint
  // is retryable and the need is re-derived server-side on every call, so a
  // transient Stripe failure can never permanently bypass required capture.
  useEffect(() => {
    if (setupCapture?.status !== 'minting') return undefined;
    let cancelled = false;
    fetch(`${payUrl(token)}/capture-setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The capture form renders the locked consent: attest the version
      // this bundle renders so the mint can stamp it (codex #5434 r1 P1).
      body: JSON.stringify(consentAttestation()),
    })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || 'Could not start the payment method setup');
        return body;
      })
      .then((body) => {
        if (cancelled) return;
        if (body.alreadyChargeable) {
          // settled:false = the held credit no longer fully covers — the
          // invoice is still payable; re-derive real state instead of
          // showing "covered, nothing due" (Codex #2507 round-9).
          if (body.settled === false) {
            window.location.replace(window.location.pathname);
            return;
          }
          setSetupCapture({ status: 'done' });
          setData((prev) => (prev?.invoice ? { ...prev, invoice: { ...prev.invoice, captureNeeded: false } } : prev));
          return;
        }
        setSetupCapture({
          status: 'ready',
          clientSecret: body.clientSecret,
          setupIntentId: body.setupIntentId,
          publishableKey: body.publishableKey || data?.stripe?.publishableKey,
        });
      })
      .catch((e) => {
        if (!cancelled) setSetupCapture({ status: 'mint-error', message: e.message });
      });
    return () => { cancelled = true; };
  }, [setupCapture?.status, token]);

  // Already paid / ACH pending → redirect to receipt page (no ?fresh=1 — this is a return visit).
  // Prepaid (covered by account credit) does NOT redirect — it renders its own
  // "covered, nothing due" state below (no payment receipt for credit coverage).
  useEffect(() => {
    if (
      data?.invoice?.status === 'paid' ||
      data?.invoice?.status === 'processing'
    ) {
      navigate(`/receipt/${token}`, { replace: true });
    }
  }, [data, navigate, token]);

  // Create Stripe PaymentIntent once invoice data loads
  useEffect(() => {
    // Stripe redirect return in flight: the redirect-return effect above owns
    // this load (setup_intent returns complete via /setup-complete; a
    // succeeded payment return posts consent then routes to the receipt).
    // Minting /setup underneath it races the lagging webhook — the POST 409s
    // and fires a spurious admin reconciliation alert plus a transient error
    // flash. Same detection as that effect; failed/processing returns fall
    // through on purpose (/setup is their documented recovery path — see the
    // redirect-return comment above).
    const returnParams = new URLSearchParams(window.location.search);
    if (returnParams.get('setup_intent') || returnParams.get('redirect_status') === 'succeeded') return;
    if (
      !data ||
      data.invoice.status === 'paid' ||
      data.invoice.status === 'prepaid' ||
      data.invoice.status === 'processing'
    )
      return;
    if (!data.stripe?.available || !data.stripe?.publishableKey) {
      const message = 'Payment processing is temporarily unavailable. Please call (941) 297-5749.';
      setPaymentError(message);
      setPaymentState('error');
      reportPaymentError(token, {
        phase: 'setup',
        methodCategory: 'card',
        message,
        code: 'stripe_unavailable',
      });
      return;
    }
    // Post /setup at most once per (token, saveCard). The partial-credit display
    // sync mutates `data` (a dependency of this effect); without this guard that
    // would re-run the effect and re-POST /setup, churning the PaymentIntent.
    const setupKey = `${token}:${saveCardDefault ? 1 : 0}`;
    if (setupPostedRef.current === setupKey) return;
    setupPostedRef.current = setupKey;
    setPaymentState('setup');
    // fetchWithNetworkRetry: Safari's "Load failed" network aborts kept
    // stranding real customers at this exact call (4 live abandonments
    // 2026-07-28 → 2026-08-25). /setup is safe to retry — the server
    // serializes on a row lock, reuses a requires_payment_method PI, and
    // mints under a Stripe idempotency key; no money moves here.
    fetchWithNetworkRetry(`${payUrl(token)}/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Echo the version this render came from — the server refuses to mint
      // a PaymentIntent against an invoice an admin edited after our GET
      // (staleInvoice 409 below), so the customer never confirms a charge
      // for line items they aren't looking at.
      // …and the consent text version this bundle renders beside the
      // save-method checkbox (codex #5434 r1 P1): the mint stamps it on
      // the PaymentIntent and refuses a stale one (409, refresh prompt).
      body: JSON.stringify({ saveCard: saveCardDefault, invoiceVersion: data.invoice.version ?? undefined, ...consentAttestation() }),
    })
      .then(async (r) => {
        const setup = await r.json().catch(() => ({}));
        if (!mountedRef.current) return new Promise(() => {});
        if (!r.ok) {
          if (setup.staleInvoice || setup.staleBalance) {
            // The invoice (or, for a combined balance payment, one of the
            // other open invoices) changed since this page rendered — reload
            // to show the customer the updated amounts before they pay.
            // Never-resolving promise: the navigation supersedes this chain.
            window.location.reload();
            return new Promise(() => {});
          }
          throw serverReportedError(setup.error || 'Failed to initialize payment', {
            status: r.status,
            inProgress: setup.inProgress,
            microdepositPending: setup.microdepositPending,
            microdeposit: setup.microdeposit,
            savedCardPending: setup.savedCardPending,
          });
        }
        return setup;
      })
      .then((setup) => {
        // The setup is where a saved promo code is redeemed (or is not): its
        // answer replaces what the GET said before the setup ran.
        if ('promoCode' in setup) setPromoVerdict(setup.promoCode);
        // Account credit fully covered the invoice at setup (no PI minted, null
        // clientSecret) — flip to the existing "covered, nothing due" prepaid
        // state instead of mounting a card form that would hang on "Loading
        // payment form…" with a null secret. A required-save invoice with
        // nothing chargeable on file additionally flags captureNeeded — the
        // mint effect below POSTs /capture-setup (retryable; the same state
        // is re-derived from the GET on any reload, so a transient mint
        // failure can never permanently bypass the required capture).
        if (setup.coveredByCredit || setup.status === 'prepaid') {
          // Credit fully covered THE ANCHOR — no combined PI exists and no
          // money moves here, so the GET-time sibling preview and any
          // plan-choice offer must clear (codex r4 P1): leaving them would
          // show a combined total or switch button on a settled invoice.
          setData((prev) => (prev
            ? { ...prev, previousBalance: null, planChoice: null, invoice: { ...prev.invoice, status: 'prepaid', captureNeeded: !!setup.captureNeeded } }
            : prev));
          setPaymentState('idle');
          return;
        }
        // Setup may have auto-applied a PARTIAL account credit (first seam to
        // apply it on a reused link) — the PI is now initialized at the reduced
        // setup.baseAmount, so sync the displayed amount due + credit line to it.
        // Otherwise the page would keep showing the pre-credit gross from the
        // earlier read-only GET while Stripe charges the reduced amount.
        // Combined balance payment: setup.baseAmount is the COMBINED total
        // (this invoice + the itemized previous balance), not this invoice's
        // amount due — sync the anchor card from ITS OWN entry in the
        // combined breakdown instead (codex r2 P1: auto-applied partial
        // credit reduces the anchor's share, and skipping the sync entirely
        // would render the pre-credit amount with no credit line while
        // Stripe charges the reduced total).
        const combinedAnchorEntry = setup.combined?.invoices?.find((i) => i.isCurrent) || null;
        const setupAmountDue = setup.combined
          ? Number(combinedAnchorEntry?.amountDue)
          : Number(setup.amountDue ?? setup.baseAmount ?? setup.amount);
        if (Number.isFinite(setupAmountDue)) {
          setData((prev) => {
            if (!prev?.invoice) return prev;
            const total = Number(prev.invoice.total ?? setupAmountDue);
            // Part payments already received are not credit: leave them out
            // of the derived credit, or a part-paid invoice reads "Account
            // credit applied" for money the office recorded by hand.
            const amountPaid = Math.max(0, Number(prev.invoice.amountPaid) || 0);
            const creditApplied = setup.creditApplied != null
              ? Math.max(0, Number(setup.creditApplied))
              : Math.max(0, Math.round((total - amountPaid - setupAmountDue) * 100) / 100);
            // CRITICAL: return the SAME object reference when nothing changed. The
            // setup effect depends on `data`, so handing back a new object every
            // time would re-run it and re-POST /setup forever. Only the first
            // partial-credit sync changes the amount; the idempotent re-run no-ops.
            const prevAmountDue = Number(prev.invoice.amountDue ?? prev.invoice.total);
            const prevCredit = Number(prev.invoice.creditApplied || 0);
            // If mount-time /setup auto-applied credit or redeemed a promo code
            // onto this invoice, drop any unchosen plan-choice offer so the
            // customer never clicks a switch that the server must now refuse.
            const clearPlanChoice = Boolean(prev.planChoice && !prev.planChoice.selected && (creditApplied > 0 || setup.promoCode?.applied));
            if (Math.abs(prevAmountDue - setupAmountDue) < 0.005
              && Math.abs(prevCredit - creditApplied) < 0.005
              && !clearPlanChoice) {
              return prev;
            }
            return {
              ...prev,
              ...(clearPlanChoice ? { planChoice: null } : {}),
              invoice: { ...prev.invoice, amountDue: setupAmountDue, creditApplied },
            };
          });
        }
        setStripeSetup({
          clientSecret: setup.clientSecret,
          paymentIntentId: setup.paymentIntentId,
          baseAmount: setup.baseAmount ?? setup.amount,
          // Post-mint row version (codex r5 P2): credit applied at mint
          // advanced updated_at; the transfer fence compares against this.
          version: setup.version ?? null,
          cardSurchargeRate: setup.cardSurchargeRate ?? 0.029,
          publishableKey: setup.publishableKey || data.stripe.publishableKey,
          // Server-authoritative combined breakdown (invoice list + total);
          // the summary renders from THIS once the PI exists, falling back
          // to the GET's previousBalance before setup completes.
          combined: setup.combined || null,
        });
        setPaymentState('ready');
      })
      .catch((err) => {
        // A 409 with inProgress means the server confirmed (via a live PI read)
        // that money is genuinely in flight — most often an ACH bank debit still
        // `processing` (clears over several business days). Showing a red
        // "payment already in progress" error here is what made customers retry
        // repeatedly; show the calm "bank payment processing" state instead. A
        // 409 WITHOUT inProgress is a recoverable conflict (e.g. a card PI stuck
        // in requires_action after an abandoned 3DS) — fall through to show the
        // error so the customer can retry.
        if (err.status === 409 && err.inProgress) {
          // Micro-deposit verification is in flight but NOT done — the same panel
          // renders verification guidance instead of "nothing more to do".
          if (err.microdepositPending) {
            setMicrodepositVerifying(true);
            setMicrodepositDetail(err.microdeposit || null);
          }
          setBankProcessing(true);
          setPaymentState('idle');
          return;
        }
        if (err.status === 409 && err.savedCardPending) {
          setSavedCardAttemptPending(true);
          setPaymentState('idle');
          return;
        }
        // A 400/409 here can mean an EARLIER attempt actually landed and only
        // its response was lost (Safari "Load failed" + network retry): e.g.
        // account credit fully settled the invoice, so the follow-up trips
        // assertInvoiceCollectible against the now-settled invoice. Reconcile
        // with one fresh GET per setup key — a settled invoice renders its
        // receipt/prepaid state from the reload; a still-collectible one
        // re-runs setup, and a repeat failure falls through to the error
        // state below (the reconcile guard makes this terminate).
        if ((err.status === 400 || err.status === 409) && setupReconcileRef.current !== setupKey) {
          setupReconcileRef.current = setupKey;
          setupPostedRef.current = null;
          setLoadAttempt((attempt) => attempt + 1);
          return;
        }
        // Allow a retry: the guard was set before the POST to stop the
        // partial-credit sync from re-posting an IN-FLIGHT setup, but a failed
        // setup must be retryable (else the customer is stuck until a reload).
        setupPostedRef.current = null;
        setPaymentState('error');
        setPaymentError(err.message);
        if (!err.serverReported) {
          reportPaymentError(token, paymentErrorPayload(err, {
            phase: 'setup',
            methodCategory: 'card',
          }));
        }
      });
  }, [data, token, saveCardDefault]);

  useEffect(() => {
    setSaveCard(saveCardDefault);
  }, [saveCardDefault, token, location.search]);

  // The server replaced the PaymentIntent for a tender switch (the old PI had
  // an incompatible PaymentMethod attached). Swap in the fresh clientSecret —
  // PaymentForm is keyed by paymentIntentId, so it fully re-mounts Stripe
  // Elements against the new intent.
  const handlePaymentIntentReplaced = useCallback(({ clientSecret, paymentIntentId, baseAmount, combined, methodCategory }) => {
    if (!clientSecret || !paymentIntentId) return;
    setPaymentError(null);
    setStripeSetup((prev) => (prev ? {
      ...prev,
      clientSecret,
      paymentIntentId,
      baseAmount: baseAmount ?? prev.baseAmount,
      // The tender the replacement was minted for (codex local max-effort
      // review on #5434): the re-mounted form starts on it instead of
      // defaulting to card and syncing a bank intent back to card.
      ...(methodCategory ? { initialMethod: methodCategory } : {}),
      // undefined = caller didn't carry a verdict; null = clear breakdown.
      ...(combined !== undefined ? { combined } : {}),
    } : prev));
  }, []);

  // /update-amount's authoritative combined verdict (codex r8 P1): null
  // clears the itemized breakdown so the invoice summary and header total
  // match what Stripe now charges (e.g. the kill switch flipped mid-session).
  const handleCombinedUpdate = useCallback((combined) => {
    setStripeSetup((prev) => (prev ? { ...prev, combined: combined || null } : prev));
  }, []);

  const handlePaymentSuccess = async (paymentIntent, methodCategory = null) => {
    try {
      const confirmRes = await fetch(`${payUrl(token)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentIntentId: paymentIntent.id, methodCategory }),
      });
      const confirmBody = await confirmRes.json().catch(() => ({}));
      if (!confirmRes.ok) {
        throw serverReportedError(confirmBody.error || 'Local payment confirmation failed');
      }
    } catch (err) {
      // Stripe already charged — webhook will reconcile if confirm failed
      console.error('Confirm call failed (webhook will reconcile):', err);
      if (!err.serverReported) {
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'confirm',
          methodCategory,
          paymentIntentId: paymentIntent.id,
        }));
      }
    }

    // Record save-payment-method consent if the customer opted in. The
    // server derives the correct authorization variant (card vs ACH —
    // they differ for NACHA/Reg E reasons) from the Stripe PaymentMethod
    // type, so we don't pass methodType from the client. The Stripe
    // webhook handles persisting the payment_methods row asynchronously
    // and back-fills the FK on the consent record.
    //
    // We check res.ok and retry once on transient failure — the server
    // can return 409/502/503 if it cannot verify the PaymentIntent or
    // method type. Payment has already succeeded by this point, so on
    // persistent failure we flag it via a query param on the receipt
    // redirect so the receipt page can surface the issue. The card may
    // be saved by Stripe (setup_future_usage) without a matching consent
    // row in that window — flagging it ensures the customer sees the
    // problem and Waves can reach out to re-confirm authorization.
    let consentFailed = false;
    // Payer-billed invoices never offer save-card (the PI isn't configured for
    // it and the consent UI is hidden), so don't post /consent off a stale
    // ?saveCard=1 parent state — the server would reject it and surface a
    // spurious consent_failed banner for an option the AP user never saw.
    if (saveCard && !data?.payer && paymentIntent.payment_method) {
      const postConsent = () => fetch(`${payUrl(token)}/consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stripePaymentMethodId: paymentIntent.payment_method, methodCategory, ...consentAttestation() }),
      });
      try {
        let res = await postConsent();
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 800));
          res = await postConsent();
        }
        if (!res.ok) {
          consentFailed = true;
          console.error(`Consent record failed: HTTP ${res.status}`);
        }
      } catch (err) {
        consentFailed = true;
        console.error('Consent record failed:', err);
        reportPaymentError(token, paymentErrorPayload(err, {
          phase: 'consent',
          methodCategory,
          paymentIntentId: paymentIntent.id,
        }));
      }
    }

    const params = consentFailed ? '?fresh=1&consent_failed=1' : '?fresh=1';
    navigate(`/receipt/${token}${params}`, { replace: true });
  };

  if (loading) {
    return (
      <WavesShell variant="customer" topBar="solid">
        <div style={{ padding: '64px 20px', textAlign: 'center', color: DOC.muted }}>
          Loading invoice…
        </div>
      </WavesShell>
    );
  }

  if (error?.status === 404) {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn>
          {/* contact="none": the affordance here has always been the phone
              number inside the sentence, not a button pair. */}
          <PublicStateCard state="not-found" title="We couldn't find that invoice" contact="none">
            The link may have expired or been mistyped. Give us a call and we'll sort it out — <HelpPhoneLink tone="dark" inline />.
          </PublicStateCard>
        </CustomerColumn>
      </WavesShell>
    );
  }

  if (error?.status === 409 && error.reconciliationRequired) {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn>
          <PublicStateCard state="error" title="Deposit received — payment paused" contact="none">
            We’re applying your deposit to this invoice now. Payment is paused while we confirm the
            updated balance, so please don’t submit another payment. Refresh this page in a moment.
          </PublicStateCard>
        </CustomerColumn>
      </WavesShell>
    );
  }

  if (error || !data) {
    return (
      <WavesShell variant="customer" topBar="solid">
        <CustomerColumn>
          <PublicStateCard
            state="error"
            title="We couldn't load that invoice"
            onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            This looks temporary. Your link is still valid&mdash;try again in a moment.
          </PublicStateCard>
        </CustomerColumn>
      </WavesShell>
    );
  }

  // Prepaid = covered by account credit. No payment is due and we don't show
  // a payment receipt (the credit may be goodwill, not a cash payment) — just
  // a friendly confirmation that nothing is owed. A required-save invoice
  // with nothing chargeable on file first runs the method-capture step:
  // credit paid THIS invoice, but the recurring plan still needs a method
  // for future visits/renewal (Codex #2507 P1).
  if (data.invoice?.status === 'prepaid') {
    return (
      <WavesShell variant="customer" topBar="solid">
        <div style={{ maxWidth: 560, margin: '48px auto', padding: '0 16px' }}>
          <BrandCard>
            {setupCapture && setupCapture.status !== 'done' ? (
              <>
                <SerifHeading style={{ marginBottom: SP.sm }}>Covered by credit — one more step</SerifHeading>
                <p style={{ margin: '0 0 16px', fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
                  Invoice {data.invoice.invoiceNumber || data.invoice.invoice_number || ''} has been
                  covered by your account credit — there's no payment today. Your recurring plan
                  does need a payment method on file for future visits, so add one below to finish up.
                </p>
                {setupCapture.status === 'minting' && (
                  <p style={{ margin: 0, fontSize: FS.body, color: DOC.muted }}>Loading secure form…</p>
                )}
                {setupCapture.status === 'mint-error' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: SP.sm }}>
                    <div style={{
                      background: 'rgba(200,16,46,0.06)',
                      border: `1px solid ${DOC.danger}`,
                      borderRadius: RADIUS.input,
                      padding: '12px 12px',
                      fontSize: FS.body,
                      color: DOC.danger,
                    }}>
                      {setupCapture.message || 'Could not start the payment method setup.'}
                    </div>
                    <button
                      type="button"
                      data-glass-accent=""
                      data-glass-size="primary"
                      onClick={() => setSetupCapture({ status: 'minting' })}
                      style={{
                        ...docButton('primary'),
                        fontSize: FS.bodyLg,
                      }}
                    >
                      Try again
                    </button>
                  </div>
                )}
                {setupCapture.status === 'bank-pending' && (
                  <p style={{ margin: 0, fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body }}>
                    Your bank needs to be verified first: in the next 1–2 business days your bank
                    statement will show {microdepositSavedPhrases(setupCapture.microdepositType).deposits} from
                    Stripe — {microdepositSavedPhrases(setupCapture.microdepositType).confirmStep} using the link
                    in the email Stripe sent you, and your payment method will be saved and enabled
                    automatically. Nothing else to do here.
                  </p>
                )}
                {setupCapture.status === 'ready' && (
                  <SetupMethodForm
                    publishableKey={setupCapture.publishableKey}
                    clientSecret={setupCapture.clientSecret}
                    setupIntentId={setupCapture.setupIntentId}
                    token={token}
                    onDone={(body) => {
                      // settled:false = the held credit no longer fully
                      // covers (spent elsewhere mid-capture) — the invoice
                      // is still payable, so re-derive real state instead
                      // of showing "covered, nothing due".
                      if (body?.settled === false) {
                        window.location.replace(window.location.pathname);
                        return;
                      }
                      setSetupCapture({ status: 'done' });
                      setData((prev) => (prev?.invoice ? { ...prev, invoice: { ...prev.invoice, captureNeeded: false } } : prev));
                    }}
                    onBankPending={(vwm) => setSetupCapture({ status: 'bank-pending', microdepositType: vwm?.microdeposit_type || null })}
                    onAchBlocked={() => setSetupCapture({ status: 'minting' })}
                  />
                )}
              </>
            ) : (
              <>
                <SerifHeading style={{ marginBottom: SP.sm }}>You're all set — nothing due</SerifHeading>
                <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
                  Invoice {data.invoice.invoiceNumber || data.invoice.invoice_number || ''} has been
                  covered by your account credit, so there's no payment to make. Thanks for being a
                  Waves customer! Questions? Give us a call — <HelpPhoneLink tone="dark" inline />.
                </p>
              </>
            )}
          </BrandCard>
        </div>
      </WavesShell>
    );
  }

  // An ACH bank payment is already in flight for this invoice (server confirmed
  // via a live PaymentIntent read). Show a calm, self-contained confirmation
  // instead of the pay form or a scary "already in progress" error — the debit
  // clears over a few business days and the receipt is emailed when it settles.
  if (bankProcessing) {
    const invoiceLabel = data.invoice?.invoiceNumber || data.invoice?.invoice_number || '';
    return (
      <WavesShell variant="customer" topBar="solid">
        <div style={{ maxWidth: 560, margin: '48px auto', padding: '0 16px' }}>
          <BrandCard>
            {microdepositVerifying ? (() => {
              const { windowLabel, depositSentence, verifyUrl } = microdepositGuidance(microdepositDetail);
              return (
                <>
                  <SerifHeading style={{ marginBottom: SP.sm }}>Verify your bank to finish paying</SerifHeading>
                  <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
                    You started a bank (ACH) payment for invoice {invoiceLabel}. Nothing has been
                    charged yet — {windowLabel} {depositSentence}
                  </p>
                  <p style={{ margin: 0, marginTop: SP.sm, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
                    Stripe also emailed you a verification link. Until then there’s nothing to
                    re-enter here. Questions? Give us a call — <HelpPhoneLink tone="dark" inline />.
                  </p>
                  {verifyUrl ? (
                    // SP.xl gap before an in-card primary CTA — matches
                    // ContractSignPage's post-copy button spacing.
                    <div style={{ marginTop: SP.xl }}>
                      <BrandButton
                        variant="primary"
                        fullWidth
                        onClick={() => window.open(verifyUrl, '_blank', 'noopener')}
                      >
                        Verify my bank account
                      </BrandButton>
                    </div>
                  ) : null}
                </>
              );
            })() : (
              <>
                <SerifHeading style={{ marginBottom: SP.sm }}>Your bank payment is processing</SerifHeading>
                <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
                  We’ve got a bank (ACH) payment in progress for invoice {invoiceLabel}. Bank transfers
                  take a few business days to clear — there’s nothing more you need to do, and we’ll
                  email your receipt once it settles.
                  {data.invoice?.heldReport ? ' Your WDO inspection report will email automatically as soon as your bank transfer clears.' : ''}
                  {' '}Questions? Give us a call — <HelpPhoneLink tone="dark" inline />.
                </p>
              </>
            )}
          </BrandCard>
        </div>
      </WavesShell>
    );
  }

  if (savedCardAttemptPending) {
    const invoiceLabel = data.invoice?.invoiceNumber || data.invoice?.invoice_number || '';
    return (
      <WavesShell variant="customer" topBar="solid">
        <div style={{ maxWidth: 560, margin: '48px auto', padding: '0 16px' }}>
          <BrandCard>
            <SerifHeading style={{ marginBottom: SP.sm }}>We’re verifying a payment attempt</SerifHeading>
            <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
              A saved payment method attempt is underway for invoice {invoiceLabel}. Please don’t
              submit another payment yet. Refresh this page in a moment; if the attempt doesn’t
              complete, the payment form will become available again. Questions? Give us a call
              — <HelpPhoneLink tone="dark" inline />.
            </p>
          </BrandCard>
        </div>
      </WavesShell>
    );
  }

  const { invoice, service, customer, payer } = data;
  const visibleLineItems = (invoice.lineItems || []).filter(item => !isDiscountLineItem(item));
  // Multi-property invoice (lines at 2+ saved properties): grouped rows; else null.
  const propertyGroups = groupInvoiceLinesByProperty(invoice.lineItems);
  const discountRows = invoiceDiscountRows(invoice.lineItems, invoice.discountAmount, invoice.discountLabel);
  const depositCreditTotal = depositCreditTotalFromLineItems(invoice.lineItems);
  const invoiceAttachments = invoice.attachments || [];
  const annualPrepay = invoice.annualPrepay || null;
  const isOverdue = invoice.status !== 'paid'
    && isInvoiceDueDateOverdue(invoice.dueDate);
  // Generated invoice titles carry a "— Month YYYY" suffix that doubles
  // the service date in the header — strip it when a service date renders.
  const rawServiceLabel = invoice.title || service.type || 'Service';
  const serviceLabel = service.date
    ? rawServiceLabel.replace(/\s+[—–-]+\s+[A-Z][a-z]+ \d{4}$/, '')
    : rawServiceLabel;
  const serviceDateLabel = service.date ? fmtDate(service.date) : null;
  const locationLine = cityStateZip(customer);
  const prepayCalloutText = annualPrepayCalloutText(invoice.annualPrepay);

  return (
    <WavesShell variant="customer" topBar="solid">
      {/* The Print button below calls window.print() — back the
          waves-no-print marker with an actual print rule (ReceiptPage
          defines its own local copy) so the newsletter card + identity
          footer and shell chrome stay out of the invoice printout. */}
      <style>{`
        @media print {
          @page { margin: 0.5in; }
          body { background: #FFFFFF !important; }
          header, footer, .waves-no-print { display: none !important; }
        }
      `}</style>
      {/* waves-print-root: glass-theme.css scopes its soft-inner-box rule to
          `.waves-print-root [data-glass-clear]`; the inactive payment-method
          icon tile below relies on it (pre-R2a this page carried
          waves-receipt-page for the same match). The only other rule on the
          class is ReceiptPage's own print override, which is not mounted here. */}
      <CustomerColumn className="waves-print-root">
        {isOverdue && (
          <div style={{
            marginBottom: SP.md,
            padding: SP.md,
            borderRadius: RADIUS.input,
            background: 'rgba(200,16,46,0.08)',
            border: '1px solid rgba(200,16,46,0.28)',
            color: DOC.danger,
            fontSize: FS.body,
            fontWeight: FW.bold,
            display: 'flex',
            alignItems: 'center',
            gap: SP.sm,
          }}>
            <Icon name="warning" size={17} strokeWidth={2} />
            <span>This invoice is overdue. Please pay at your earliest convenience.</span>
          </div>
        )}

        {/* Invoice PDF is the pre-existing server render; document icon tile
            removed with the other decorative icons (owner 2026-07-09). */}
        <DocumentActionBar
          pdfUrl={`${payUrl(token)}/invoice.pdf`}
          pdfFileName="Waves_Invoice.pdf"
          shareTitle={`Waves invoice ${invoice.invoiceNumber || ''}`.trim()}
        />
        <BrandCard padding={24}>
          {/* No status chip (owner 2026-09-04) — the due panel below carries
              the due / overdue state. */}
          <div style={{ marginBottom: SP.lg }}>
            <SerifHeading style={{ marginBottom: SP.xs }}>Pay your invoice</SerifHeading>
            <div style={{ fontSize: FS.bodyLg, color: DOC.muted, lineHeight: LH.body }}>
              Invoice {invoice.invoiceNumber},{' '}
              <span style={isOverdue ? { color: DOC.danger, fontWeight: FW.bold } : undefined}>
                {/* No due date = payable now (the retired chip's fallback). */}
                {invoice.dueDate ? `${isOverdue ? 'was due' : 'due'} ${formatInvoiceDate(invoice.dueDate)}` : 'due now'}
              </span>
            </div>
            <AmountToPay invoice={invoice} data={data} stripeSetup={stripeSetup} serviceLabel={serviceLabel} />
          </div>

            {/* Card form sits above the invoice details so it is near the top on a
                phone (owner 2026-11-06); the DocumentActionBar stays first. The FAQ
                and "Other ways to pay" stay below the details, in the second panel.
                waves-no-print: the payment inputs, consent and Pay button stay off the invoice printout. */}
            <div className="waves-pay-payment-panel waves-no-print" style={{ marginBottom: SP.xl }}>
            <HeldWdoReportNotice heldReport={invoice.heldReport} />
            {/* "Pay securely / amount / status" header removed (owner
                2026-08-31: the Pay button already states the charge); the
                Secure badge went with every other status chip (owner
                2026-09-04). */}

            {paymentError && (
              <div role="alert" style={{
                background: 'rgba(200,16,46,0.06)',
                border: `1px solid ${DOC.danger}`,
                borderRadius: RADIUS.input,
                padding: '12px 16px',
                fontSize: FS.body,
                color: DOC.danger,
                marginBottom: SP.md,
                lineHeight: LH.body,
              }}>
                {paymentError}
              </div>
            )}
            {paymentState === 'ready' && stripeSetup ? (
              <PaymentForm
                key={stripeSetup.paymentIntentId}
                onFormReadyChange={setBankFormReady}
                initialMethod={stripeSetup.initialMethod || 'card'}
                publishableKey={stripeSetup.publishableKey}
                clientSecret={stripeSetup.clientSecret}
                amount={stripeSetup.baseAmount}
                paymentIntentId={stripeSetup.paymentIntentId}
                token={token}
                cardSurchargeRate={stripeSetup.cardSurchargeRate}
                onSuccess={handlePaymentSuccess}
                onBankVerificationPending={(md) => {
                  setMicrodepositDetail(microdepositDetailFromNextAction(md));
                  setMicrodepositVerifying(true);
                  setBankProcessing(true);
                  setPaymentState('idle');
                }}
                onError={(msg) => setPaymentError(msg)}
                saveCard={payer ? false : saveCard}
                saveCardLocked={!payer && saveCardRequired}
                onSaveCardChange={setSaveCard}
                thirdPartyBilled={!!payer}
                customerName={payer ? payer.name : [customer.firstName, customer.lastName].filter(Boolean).join(' ')}
                customerEmail={payer ? (payer.email || '') : customer.email}
                onPaymentIntentReplaced={handlePaymentIntentReplaced}
                onCombinedUpdate={handleCombinedUpdate}
              />
            ) : paymentState === 'error' ? null : (
              <div style={{ padding: '24px 0', textAlign: 'center', color: DOC.muted, fontSize: FS.body }}>
                Loading payment form…
              </div>
            )}
            </div>

            {prepayCalloutText && (
              <div style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: SP.sm,
                padding: SP.md,
                borderRadius: RADIUS.input,
                marginBottom: SP.lg,
                background: '#EEF6FF',
                border: '1px solid #BFE4F8',
              }}>
                {/* Calendar icon tile removed (owner 2026-07-09 — no decorative icons). */}
                <div style={{ minWidth: 0 }}>
                  <div style={{ ...eyebrow, color: '#065A8C', marginBottom: SP.xxs }}>Annual prepayment</div>
                  <div style={{ fontSize: FS.body, color: DOC.ink, lineHeight: LH.body }}>
                    {prepayCalloutText}
                  </div>
                  <CoverageVisitsList
                    visits={annualPrepay?.coverageVisits}
                    status={annualPrepay?.status}
                  />
                </div>
              </div>
            )}

            <AnnualPrepayInvoicePanel term={annualPrepay} />

            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: SP.md,
              marginBottom: SP.lg,
            }}>
              <DetailBlock label="Billed to">
                {payer ? (
                  <>
                    <div style={{ fontWeight: FW.bold }}>{payer.name}</div>
                    {payer.address && <div>{payer.address}</div>}
                    {[payer.city, [payer.state, payer.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') && (
                      <div>{[payer.city, [payer.state, payer.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')}</div>
                    )}
                    {payer.poNumber && <div style={{ color: DOC.muted }}>PO: {payer.poNumber}</div>}
                  </>
                ) : (
                  <>
                    <div style={{ fontWeight: FW.bold }}>{fullName(customer)}</div>
                    {customer.address && <div>{customer.address}</div>}
                    {locationLine && <div>{locationLine}</div>}
                  </>
                )}
              </DetailBlock>
              {propertyGroups ? (
                <DetailBlock label="Service addresses">
                  {propertyGroups.map((group) => (
                    <div key={`${group.property_id}|${group.label}`}>{group.label}</div>
                  ))}
                </DetailBlock>
              ) : payer && (
                <DetailBlock label="Service address">
                  <div style={{ fontWeight: FW.bold }}>{fullName(customer)}</div>
                  {customer.address && <div>{customer.address}</div>}
                  {locationLine && <div>{locationLine}</div>}
                </DetailBlock>
              )}
              <DetailBlock label="Service">
                <div style={{ fontWeight: FW.bold }}>{serviceLabel}</div>
                {serviceDateLabel && <div>{serviceDateLabel}</div>}
                {service.techName && <div style={{ color: DOC.muted }}>Technician: {service.techName}</div>}
              </DetailBlock>
            </div>

            {visibleLineItems.length > 0 && (
              <div style={{ marginBottom: SP.lg }}>
                <div style={{ ...eyebrow, marginBottom: SP.xs }}>Invoice items</div>
                <div style={{ border: `1px solid ${DOC.border}`, borderRadius: RADIUS.input, overflow: 'hidden' }}>
                  <div data-glass="soft" style={{
                    ...eyebrow,
                    display: 'grid',
                    gridTemplateColumns: '1fr auto auto',
                    gap: '0 16px',
                    padding: '12px',
                    background: CUSTOMER_SURFACE.page,
                    borderBottom: `1px solid ${CUSTOMER_SURFACE.border}`,
                  }}>
                    <div>Description</div>
                    <div style={{ textAlign: 'right' }}>Qty</div>
                    <div style={{ textAlign: 'right', minWidth: 82 }}>Amount</div>
                  </div>
                  {propertyGroups ? (
                    <PropertyLineGroups groups={propertyGroups} fmtCurrency={fmtCurrency} />
                  ) : visibleLineItems.map((item, idx) => (
                    <div
                      key={idx}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '1fr auto auto',
                        gap: '0 16px',
                        padding: '12px',
                        borderBottom: idx < visibleLineItems.length - 1 ? `1px solid ${DOC.border}` : 'none',
                        fontSize: FS.body,
                        color: DOC.ink,
                        alignItems: 'start',
                      }}
                    >
                      <div style={{ lineHeight: LH.snug, minWidth: 0 }}>{item.description}</div>
                      <div style={{ textAlign: 'right', fontFamily: DOC_FONT }}>
                        {item.quantity || 1}
                      </div>
                      <div style={{ textAlign: 'right', fontFamily: DOC_FONT, minWidth: 82, fontWeight: FW.semibold }}>
                        {fmtCurrency(item.amount ?? (item.quantity || 1) * (item.unit_price || 0))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {invoiceAttachments.length > 0 && (
              <div style={{ marginBottom: SP.lg }}>
                <div style={{ ...eyebrow, marginBottom: SP.xs }}>Attachments</div>
                <div style={{ display: 'grid', gap: SP.xs }}>
                  {invoiceAttachments.map((attachment) => (
                    <a
                      key={attachment.id}
                      href={`${payUrl(token)}/attachments/${attachment.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-glass="chip" data-glass-pill=""
                      style={{
                        minHeight: 44,
                        display: 'grid',
                        gridTemplateColumns: 'auto minmax(0, 1fr) auto',
                        alignItems: 'center',
                        gap: SP.sm,
                        padding: '12px 12px',
                        borderRadius: RADIUS.input,
                        border: `1px solid ${DOC.border}`,
                        color: DOC.ink,
                        textDecoration: 'none',
                        background: DOC.surface,
                      }}
                    >
                      <Icon name="paperclip" size={16} strokeWidth={2} />
                      <span style={{ minWidth: 0 }}>
                        <span style={{
                          display: 'block',
                          fontSize: FS.body,
                          fontWeight: FW.bold,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}>
                          {attachment.fileName}
                        </span>
                        <span style={{ display: 'block', fontSize: FS.body, color: DOC.muted, marginTop: 2 }}>
                          {fmtFileSize(attachment.fileSizeBytes)}
                        </span>
                      </span>
                      <Icon name="download" size={16} strokeWidth={2} style={{ color: DOC.brand }} />
                    </a>
                  ))}
                </div>
              </div>
            )}

            {/* Summary panel only renders when it carries information the
                line items don't: an adjustment chain (discount/tax/deposit/
                credit, with Subtotal and Total due bracketing it) or a
                combined-balance itemization. A bare "Total due" that repeats
                the line-item figure was removed (owner 2026-08-31). */}
            {(() => {
              // taxAmount alone (no isCommercial guard): a frozen
              // commercial contract keeps its committed tax even after the
              // customer's property_type flips residential — the tax ROW
              // stays gated on isCommercial (pre-existing rule) but the
              // summary must still render so Total due shows the figure
              // actually charged (Codex P1, round 4).
              const hasAdjustments = invoice.discountAmount > 0
                || invoice.taxAmount > 0
                || depositCreditTotal > 0
                || Number(invoice.creditApplied) > 0
                || Number(invoice.amountPaid) > 0;
              const combinedPreviewPossible = !!(stripeSetup?.combined || (!stripeSetup && data.previousBalance?.invoices?.length));
              // Only a SINGLE line item states the total on its own; zero
              // items shows no figure at all and multiple items show only
              // per-item prices — both keep Total due (Codex P2, round 5).
              const needsTotalFallback = visibleLineItems.length !== 1;
              /* token-sheet preview: totals always render */
              return (
            <div data-glass="soft" style={{ ...subtlePanel, padding: SP.md, marginBottom: SP.xl }}>
              <SummaryRow label="Subtotal" value={fmtCurrency(invoice.subtotal)} />
              {discountRows.map((row) => (
                <SummaryRow key={row.label} label={row.label} value={`− ${fmtCurrency(row.amount)}`} />
              ))}
              {invoice.taxAmount > 0 && customer?.isCommercial && (
                <SummaryRow label={`Tax (${(Number(invoice.taxRate || 0) * 100).toFixed(2)}%)`} value={fmtCurrency(invoice.taxAmount)} />
              )}
              {depositCreditTotal > 0 && (
                <SummaryRow label="Deposit paid at acceptance" value={`− ${fmtCurrency(depositCreditTotal)}`} />
              )}
              {Number(invoice.creditApplied) > 0 && (
                <SummaryRow label="Account credit applied" value={`− ${fmtCurrency(invoice.creditApplied)}`} />
              )}
              {Number(invoice.amountPaid) > 0 && (
                <SummaryRow label="Paid so far" value={`− ${fmtCurrency(invoice.amountPaid)}`} />
              )}
              <SummaryRow label="Total due" value={fmtCurrency(invoice.amountDue ?? invoice.total)} strong />
              {(() => {
                // Combined balance payment (server-gated): itemize the other
                // open invoices this payment also settles. Once /setup has
                // minted the PI its breakdown is authoritative; before that,
                // the GET's previousBalance previews the same selection.
                const combinedSetup = stripeSetup?.combined;
                const prev = combinedSetup
                  ? (() => {
                    // The setup breakdown carries no past-due verdict (it is
                    // money-path data); keep the GET preview's, by invoice number.
                    const pastDueByNumber = new Map((data.previousBalance?.invoices || []).map((i) => [i.invoiceNumber, i.pastDue === true]));
                    const others = combinedSetup.invoices
                      .filter((i) => !i.isCurrent)
                      .map((i) => ({ ...i, pastDue: pastDueByNumber.get(i.invoiceNumber) === true }));
                    return {
                      invoices: others,
                      total: Math.round(others.reduce((s, i) => s + Number(i.amountDue || 0), 0) * 100) / 100,
                      combinedTotal: combinedSetup.total,
                    };
                  })()
                  // Once /setup has answered, ITS verdict is authoritative
                  // (codex r3 P0): a setup with no combined allocation
                  // (required-save capture hold, siblings became
                  // ineligible) charges the anchor alone — falling back to
                  // the GET preview would show a total Stripe won't charge.
                  : (stripeSetup ? null : data.previousBalance);
                if (!prev || !prev.invoices?.length) return null;
                return (
                  <>
                    <div style={{ ...eyebrow, marginTop: SP.md, marginBottom: SP.xs }}>Also due on your account</div>
                    {prev.invoices.map((inv) => {
                      // The date tells repeated services apart and shows
                      // which balance is older (codex r10 P2) — prefer the
                      // service date, fall back to the due date.
                      const rowDate = inv.serviceDate || inv.dueDate;
                      return (
                        <SummaryRow
                          key={inv.invoiceNumber}
                          label={<>
                            {`Invoice ${inv.invoiceNumber}${inv.serviceType ? ` — ${inv.serviceType}` : ''}${rowDate ? ` (${fmtDate(rowDate)})` : ''}`}
                            {/* pastDue is the server's ET-correct overdue verdict (open-balance is_overdue) — no date math here. */}
                            {inv.pastDue && inv.dueDate && <span style={{ display: 'block', color: DOC.danger, fontSize: FS.body, fontWeight: FW.medium }}>Past due since {fmtDate(inv.dueDate)}</span>}
                          </>}
                          value={fmtCurrency(inv.amountDue)}
                          muted
                        />
                      );
                    })}
                    <SummaryRow label="Previous balance" value={fmtCurrency(prev.total)} />
                    <SummaryRow label="Total due today" value={fmtCurrency(prev.combinedTotal)} strong />
                    <div style={{ marginTop: SP.sm, fontSize: FS.body, color: DOC.muted, fontFamily: DOC_FONT }}>
                      See every invoice in detail in your {signedInSafe()
                        ? <AccountHomeLink style={{ color: DOC.ink, fontWeight: FW.semibold }}>customer portal</AccountHomeLink>
                        : <a href="/login" style={{ color: DOC.ink, fontWeight: FW.semibold }}>customer portal</a>} or the Waves app.
                    </div>
                  </>
                );
              })()}
            </div>
              );
            })()}

            {/* Pay per application or prepay the year (GATE_PAY_PLAN_CHOICE):
                the server sends the block only on the first invoice of an
                accepted plan. A pick goes to the prepay invoice's own pay
                page; this invoice stays payable. */}
            <PayPlanChoice
              planChoice={data.planChoice}
              panelStyle={subtlePanel}
              onChosen={(nextPayUrl) => { if (mountedRef.current) window.location.assign(nextPayUrl); }}
              choosePrepay={async () => {
                const response = await fetch(`${payUrl(token)}/plan-choice`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ plan: 'prepay_annual' }),
                });
                const result = await response.json().catch(() => ({}));
                return response.ok ? { ok: true, payUrl: result.payUrl } : { ok: false };
              }}
            />

            {/* Promo code (GATE_PAY_PROMO_CODE): the server sends the block
                only where a code can be entered or is already on the invoice.
                Saving one changes what is due, so the page takes the same
                full reload a stale invoice does: /setup then posts the
                credit and prices the payment at the new amount. */}
            <PayPromoCode
              promoCode={promoVerdict === undefined ? data.promoCode : promoVerdict}
              panelStyle={subtlePanel}
              onSaved={() => { if (mountedRef.current) window.location.reload(); }}
              submitCode={async (code) => {
                const response = await fetch(`${payUrl(token)}/promo-code`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ code }),
                });
                const result = await response.json().catch(() => ({}));
                return response.ok ? { ok: true } : { ok: false, error: result.error };
              }}
            />

            {invoice.notes && (
              <div data-glass="soft" style={{ marginBottom: SP.xl, ...subtlePanel, padding: SP.md }}>
                <div style={{ ...eyebrow, marginBottom: SP.xs }}>Notes</div>
                <p style={{ margin: 0, fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body, whiteSpace: 'pre-wrap' }}>
                  {invoice.notes}
                </p>
              </div>
            )}

            {/* Second panel (same print-hidden panel class as the card form's) keeps the FAQ and other ways to pay at the end of the card. */}
            <div className="waves-pay-payment-panel waves-no-print">
            <PayFaq
              cardSurchargeRate={stripeSetup?.cardSurchargeRate}
              zelle={!!data.manualPayOptions?.zelle?.recipient && !stripeSetup?.combined && !(data.manualPayOptions?.creditPending && !stripeSetup)}
              saveRequired={!payer && saveCardRequired}
              thirdPartyBilled={!!payer}
              bankFormReady={bankFormReady}
            />
            {/* Hidden once /setup reports a combined-balance PI (the server
                already withholds the block when siblings preview; this
                covers the setup verdict). Amount: /setup's post-credit
                anchor amount once it answers, else the GET's projected
                post-credit amount — never the raw pre-credit amountDue. */}
            {/* creditPending: account credit will apply at /setup, so until
                /setup answers (post-credit baseAmount) no transfer is offered
                at all — a projection is not a reservation (codex r3 P1). */}
            {!stripeSetup?.combined && !(data.manualPayOptions?.creditPending && !stripeSetup) && (
              <OtherWaysToPay
                options={data.manualPayOptions}
                invoiceNumber={invoice.invoiceNumber}
                amountDue={stripeSetup?.baseAmount ?? data.manualPayOptions?.amountDue ?? invoice.amountDue ?? invoice.total}
                token={token}
                version={stripeSetup?.version ?? data.manualPayOptions?.version ?? invoice.version ?? null}
                onInvoiceChanged={(fresh) => {
                  // A mounted PaymentForm confirms the PI it was minted for
                  // (pre-push P0): once /setup has answered, a changed
                  // invoice takes the SAME full reload the staleInvoice 409
                  // path uses — never a data swap beside the old client
                  // secret. Before /setup answers there is no PI to strand.
                  if (stripeSetup) { window.location.reload(); return; }
                  setData(fresh);
                }}
              />
            )}
            </div>

            {/* In-card PDF/Print chips superseded by the DocumentActionBar
                at the top of the page (owner 2026-07-09). */}
          </BrandCard>

        {/* "Questions about this invoice?" help line removed (owner 2026-07-09). */}
      </CustomerColumn>
    </WavesShell>
  );
}
