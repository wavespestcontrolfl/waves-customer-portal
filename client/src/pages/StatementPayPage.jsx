/**
 * Public statement pay page — `/pay/statement/:token` (third-party payer P5b).
 *
 * The AP-facing counterpart to the invoice pay page (PayPageV2). An accounts-
 * payable contact opens the consolidated NET statement's pay link and settles it
 * online; the charge lands on the PAYER's Stripe customer, never a homeowner. The
 * statement settles to `paid` (cascading to its accrued invoices) via the Stripe
 * webhook — this page only confirms the PaymentIntent.
 *
 * Mirrors PayPageV2's proven two-step surcharge flow (card: createPaymentMethod →
 * /quote → confirm → /finalize → handleNextAction; ACH: confirmPayment direct, no
 * surcharge), trimmed of invoice-only machinery (no live /update-amount sync, no
 * express checkout, no save-card/consent — none of which the statement backend
 * exposes). Backend: server/routes/pay-statement.js (gated GATE_PAYER_STATEMENTS;
 * a disabled gate 404s, which renders the "couldn't find that statement" state).
 *
 * Customer-facing warm brand (NOT admin monochrome).
 */

import { useState, useEffect, useRef, useCallback } from "react";
import { useGlassSurface } from '../glass/glass-engine';
import { useParams } from "react-router-dom";
import { useNoIndexMeta, usePageTitle } from "../hooks/useNoIndexMeta";
// COLORS is used ONLY inside the Stripe Elements appearance config — the
// Stripe iframe can't resolve our CSS vars, so it needs literals (same
// pattern as PayPageV2). All inline page styles use theme-doc roles.
import { COLORS } from "../theme-brand";
import { DOC, DOC_FONT, FS, FW, LH, SP, RADIUS, SHADOW } from "../theme-doc";
import { WavesShell, CustomerColumn, BrandCard, BrandButton, SerifHeading, HelpPhoneLink, PublicStateCard } from "../components/brand";
import PublicLoadError from '../components/PublicLoadError';
import DocumentActionBar from "../components/DocumentActionBar";
import { getStripe } from "../lib/stripeLoader";
import { microdepositDetailFromNextAction, microdepositGuidance } from "../lib/microdeposit";
import { CARD_SURCHARGE_NOTICE } from "../lib/cardSurcharge";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

// Paragraph 1 of the micro-deposit-pending notice, whichever way we learned
// about it (setup 409 on a revisit, or a fresh confirmPayment result). The
// render branch adds paragraph 2 (Stripe's email + questions) so the copy
// matches the invoice pay page's two-paragraph layout.
function statementMicrodepositNotice(detail) {
  const g = microdepositGuidance(detail);
  return (
    `You started a bank (ACH) payment for this statement. Nothing has been charged yet — ` +
    `${g.windowLabel} ${g.depositSentence}`
  );
}

const fmtCurrency = (n) =>
  `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// DATE-only strings ('YYYY-MM-DD') render in UTC so they never shift a day.
const fmtDate = (d) =>
  d ? new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : null;

function SummaryRow({ label, value, strong }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: SP.sm, padding: "6px 0", fontSize: strong ? FS.lead : FS.bodyLg, color: strong ? DOC.ink : DOC.muted, fontWeight: strong ? FW.bold : FW.regular }}>
      <span>{label}</span>
      <span style={{ fontVariantNumeric: "tabular-nums" }}>{value}</span>
    </div>
  );
}

// ── Stripe Elements + surcharge flow ──────────────────────────────
function StatementPaymentForm({ token, publishableKey, clientSecret, paymentIntentId, baseAmount, surchargeRateBps, billingName, billingEmail, onSuccess, onBankVerificationPending, onFinalizeFailed }) {
  const mountRef = useRef(null);
  const elementsRef = useRef(null);
  const stripeRef = useRef(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Bank first (owner 2026-11-01): the Payment Element lists US bank account
  // first, so its open row at mount is bank. Seed the ref + state to match —
  // Stripe is not guaranteed to fire a 'change' event at mount.
  const selectedMethodRef = useRef("us_bank_account");
  const [ready, setReady] = useState(false);
  const [processing, setProcessing] = useState(false);
  // Synchronous mirror of `processing` for the submit/finalize single-flight
  // guards — state alone lags a double-tap in the same frame (both reads see
  // the stale false), so the ref flips before any await. Mirrors PayPageV2's
  // ref-based tender-lock pattern; kept in lockstep via setProcessingSync.
  const processingRef = useRef(false);
  const setProcessingSync = (value) => {
    processingRef.current = value;
    setProcessing(value);
  };
  const [elementError, setElementError] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedMethod, setSelectedMethod] = useState("us_bank_account");
  const [quote, setQuote] = useState(null); // { quoteToken, base, surcharge, total, rateBps }
  const [awaitingConfirm, setAwaitingConfirm] = useState(false);

  const pct = (() => {
    const bps = Number(quote?.rateBps ?? surchargeRateBps);
    return Number.isFinite(bps) && bps > 0 ? Number((bps / 100).toFixed(2)).toString() : null;
  })();

  useEffect(() => {
    if (!publishableKey || !clientSecret) return undefined;
    let cancelled = false;
    let paymentElement = null;
    setReady(false);
    setAwaitingConfirm(false);
    setQuote(null);
    setElementError(null);
    setLoadFailed(false);
    (async () => {
      try {
        const stripe = await getStripe(publishableKey);
        if (cancelled) return;
        stripeRef.current = stripe;
        const elements = stripe.elements({
          clientSecret,
          paymentMethodCreation: "manual",
          appearance: {
            theme: "stripe",
            variables: {
              colorPrimary: COLORS.glassNavy,
              colorBackground: COLORS.white,
              colorText: COLORS.navy,
              colorDanger: COLORS.red,
              fontFamily: DOC_FONT,
              borderRadius: `${RADIUS.input}px`,
              spacingUnit: "4px",
            },
            // Mirrors PayPageV2's primary Elements config so statement card
            // fields render identically to invoice card fields.
            rules: {
              ".Input": {
                border: "1px solid #E2E8F0",
                boxShadow: "none",
                padding: "12px 14px",
              },
              ".Input:focus": {
                border: `1px solid ${DOC.navyLiteral}`,
                boxShadow: SHADOW.focusRing,
              },
              ".Label": {
                fontSize: `${FS.body}px`,
                fontWeight: `${FW.medium}`,
                color: COLORS.textBody,
              },
              ".Tab": {
                border: "1px solid #E2E8F0",
                borderRadius: `${RADIUS.input}px`,
              },
              ".Tab--selected": {
                borderColor: COLORS.glassNavy,
                backgroundColor: "rgba(4,57,94,0.08)",
              },
            },
          },
        });
        if (cancelled) return;
        elementsRef.current = elements;
        // Seed billing details — us_bank_account (ACH) confirmation REQUIRES a
        // name + email; the statement only knows the AP contact (company + AP
        // email), so prefill those so a bank-transfer confirm doesn't fail for
        // missing billing details.
        const billingDetails = {};
        if (billingName) billingDetails.name = billingName;
        if (billingEmail) billingDetails.email = billingEmail;
        paymentElement = elements.create("payment", {
          layout: { type: "accordion", defaultCollapsed: false, radios: true, spacedAccordionItems: true },
          paymentMethodOrder: ["us_bank_account", "card"],
          wallets: { applePay: "never", googlePay: "never" },
          ...(Object.keys(billingDetails).length ? { defaultValues: { billingDetails } } : {}),
        });
        paymentElement.on("ready", () => { if (!cancelled) setReady(true); });
        paymentElement.on("change", (event) => {
          if (cancelled) return;
          // Any edit invalidates a pending quote (the PM may have changed).
          setAwaitingConfirm(false);
          setQuote(null);
          setElementError(event.error?.message || null);
          const next = event.value?.type || null;
          if (next && next !== selectedMethodRef.current) {
            selectedMethodRef.current = next;
            setSelectedMethod(next);
          }
        });
        if (cancelled || !mountRef.current) {
          try { paymentElement.destroy?.(); } catch { /* ignore */ }
          paymentElement = null;
          return;
        }
        paymentElement.mount(mountRef.current);
      } catch (err) {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      try { paymentElement?.destroy?.(); } catch { /* ignore */ }
    };
  }, [publishableKey, clientSecret]);

  // Card: submit → createPaymentMethod → /quote → show surcharge. ACH: confirm now.
  const handleSubmit = useCallback(async () => {
    if (!stripeRef.current || !elementsRef.current || processing || processingRef.current) return;
    setProcessingSync(true);
    setElementError(null);

    // ACH — no surcharge; confirm the base-amount PI directly.
    if (selectedMethodRef.current === "us_bank_account") {
      try {
        // Clean return URL — strip any stale Stripe params (payment_intent*,
        // redirect_status) from the current URL so a retry off a bookmarked/failed
        // return doesn't send the next redirect back with TWO secrets (the page
        // reads the first via URLSearchParams.get and would bind to the stale one).
        const returnUrl = window.location.origin + window.location.pathname;
        const { error, paymentIntent: pi } = await stripeRef.current.confirmPayment({
          elements: elementsRef.current,
          confirmParams: { return_url: returnUrl },
          redirect: "if_required",
        });
        if (!mountedRef.current) return;
        if (error) { setElementError(error.message); setProcessingSync(false); return; }
        if (pi && (pi.status === "succeeded" || pi.status === "processing")) onSuccess?.(pi);
        else if (pi?.status === "requires_action") {
          // Manual account entry falls back to micro-deposit verification —
          // requires_action with verify_with_microdeposits is neither an error
          // nor a success. Hand the page the same "verify your bank" state a
          // revisit gets from the setup 409 (mirrors PayPageV2).
          if (pi.next_action?.type === "verify_with_microdeposits") {
            onBankVerificationPending?.(pi.next_action.verify_with_microdeposits || {});
            return;
          }
          setElementError("Additional verification required.");
          setProcessingSync(false);
        } else {
          setElementError("Payment was not completed. Please try again.");
          setProcessingSync(false);
        }
      } catch (err) {
        setElementError(err.message || "Payment failed.");
        setProcessingSync(false);
      }
      return;
    }

    // Card — Step 1: create the PaymentMethod, then quote the surcharge.
    try {
      const { error: submitError } = await elementsRef.current.submit();
      if (submitError) { setElementError(submitError.message); setProcessingSync(false); return; }

      const { error: pmError, paymentMethod } = await stripeRef.current.createPaymentMethod({ elements: elementsRef.current });
      if (pmError) { setElementError(pmError.message); setProcessingSync(false); return; }

      const res = await fetch(`${API_BASE}/pay/statement/${encodeURIComponent(token)}/quote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paymentMethodId: paymentMethod.id }),
      });
      const q = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(q.error || "Could not get a surcharge quote.");
      setQuote(q);
      setAwaitingConfirm(true);
      setProcessingSync(false);
    } catch (err) {
      setElementError(err.message || "Payment failed.");
      setProcessingSync(false);
    }
  }, [processing, token, onSuccess, onBankVerificationPending]);

  // Card: Step 2 — apply surcharge + confirm. Settles via webhook, not here.
  //
  // /finalize updates the shared PI to base+surcharge before confirming. So on
  // ANY failure here the PI is left at the card-surcharged amount — a subsequent
  // attempt (retry card, or switch to ACH which carries no surcharge) on that same
  // PI would charge the wrong amount and fail webhook amount-agreement. Every
  // failure path therefore calls `onFinalizeFailed`, which resets the statement
  // back to a fresh BASE-amount PaymentIntent (re-running /setup) before another
  // attempt. We do NOT reset on quote/ACH failures — those never mutate the PI.
  const handleFinalize = useCallback(async () => {
    if (!quote || processing || processingRef.current) return;
    setProcessingSync(true);
    setElementError(null);
    const fail = (message) => onFinalizeFailed?.(message || "Payment was not completed. Please try again.");
    try {
      const res = await fetch(`${API_BASE}/pay/statement/${encodeURIComponent(token)}/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quoteToken: quote.quoteToken }),
      });
      const result = await res.json().catch(() => ({}));
      if (!mountedRef.current) return;
      if (!res.ok) { fail(result.error || "Payment failed."); return; }

      if (result.requiresAction && result.clientSecret) {
        const { error: actionError, paymentIntent: actionPI } = await stripeRef.current.handleNextAction({ clientSecret: result.clientSecret });
        if (!mountedRef.current) return;
        if (actionError) { fail(actionError.message); return; }
        if (actionPI && (actionPI.status === "succeeded" || actionPI.status === "processing")) {
          onSuccess?.({ id: actionPI.id, status: actionPI.status });
          return;
        }
        fail("Payment could not be completed. Please try again.");
        return;
      }

      if (result.status === "succeeded" || result.status === "processing") {
        onSuccess?.({ id: result.paymentIntentId, status: result.status });
      } else {
        fail("Payment was not completed. Please try again or use another method.");
      }
    } catch (err) {
      fail(err.message || "Payment failed.");
    }
  }, [quote, processing, token, onSuccess, onFinalizeFailed]);

  if (loadFailed) {
    return (
      <p style={{ fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body }}>
        We couldn&rsquo;t load the secure payment form. Please refresh, or call us — <HelpPhoneLink tone="dark" inline /> — to pay by phone.
      </p>
    );
  }

  return (
    <div>
      <div ref={mountRef} />
      {selectedMethod !== "us_bank_account" && pct && !awaitingConfirm && (
        <p style={{ fontSize: FS.body, color: DOC.muted, marginTop: SP.sm }}>
          Credit cards add up to {pct}% to cover processing. Debit cards and bank transfers have no added fee.
        </p>
      )}

      {awaitingConfirm && quote && (
        <div style={{ marginTop: SP.md, padding: SP.md, borderRadius: RADIUS.input, background: DOC.soft }}>
          <SummaryRow label="Statement total" value={fmtCurrency(quote.base)} />
          {quote.surcharge > 0 && <SummaryRow label={`Card surcharge (${pct}%)`} value={fmtCurrency(quote.surcharge)} />}
          {quote.surcharge > 0 && (
            <p data-testid="card-surcharge-notice" style={{ fontSize: FS.body, color: DOC.muted, lineHeight: LH.body, margin: `0 0 ${SP.xs}px` }}>
              {CARD_SURCHARGE_NOTICE}
            </p>
          )}
          <div style={{ borderTop: `1px solid ${DOC.border}`, marginTop: 6, paddingTop: 6 }}>
            <SummaryRow label="Amount to charge" value={fmtCurrency(quote.total)} strong />
          </div>
        </div>
      )}

      {elementError && (
        <p role="alert" style={{ fontSize: FS.body, color: DOC.danger, marginTop: SP.sm }}>{elementError}</p>
      )}

      <div style={{ marginTop: SP.md }}>
        <BrandButton
          variant="primary"
          fullWidth
          onClick={awaitingConfirm ? handleFinalize : handleSubmit}
          disabled={!ready || processing}
        >
          {processing
            ? "Processing…"
            : awaitingConfirm && quote
            ? `Pay ${fmtCurrency(quote.total)}`
            : "Continue to payment"}
        </BrandButton>
      </div>
    </div>
  );
}

export default function StatementPayPage() {
  // Full liquid-glass scene (owner 2026-07-09 — the quiet 'pro' wash is
  // retired; the pay lane renders the same scene as every glass surface).
  // Native data-glass markup — no classify() walker on this page.
  useGlassSurface(true);
  useNoIndexMeta();
  usePageTitle('Statement Payment | Waves Pest Control');
  const { token } = useParams();
  // Key by token so navigating to another statement unmounts the prior tree
  // and isolates every in-flight payment confirmation and setup response.
  return <StatementPayPageInner key={token} token={token} />;
}

function StatementPayPageInner({ token }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null); // null | notfound | temporary
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [setup, setSetup] = useState(null);
  const [setupError, setSetupError] = useState(null);
  // A benign in-flight state (ACH debit processing, or a micro-deposit
  // verification the payer hasn't finished) — shown as calm guidance, NOT the
  // red setup-error path which tells them to refresh/call.
  const [setupNotice, setSetupNotice] = useState(null);
  // Micro-deposit verification detail ({ microdepositType, hostedVerificationUrl,
  // arrivalDate }) from the server 409 or a fresh confirmPayment next_action —
  // drives the "Verify my bank account" button under the setup notice.
  const [microdepositDetail, setMicrodepositDetail] = useState(null);
  const [paid, setPaid] = useState(false);
  const [payNotice, setPayNotice] = useState(null); // recovery message across a PI reset
  // Stripe redirect return (3DS / ACH bank-redirect). Stripe appends
  // `payment_intent_client_secret` + `redirect_status` to the return URL. We do
  // NOT trust the param alone: a stale/bookmarked return URL would otherwise
  // suppress the retry form even after an ACH failure reverted the statement back
  // to payable. Instead we RETRIEVE the PaymentIntent and trust its real status —
  // `done` only when it's actually succeeded/processing, else `retry` (show form).
  const [redirectClientSecret] = useState(() => {
    try { return new URLSearchParams(window.location.search).get("payment_intent_client_secret"); } catch { return null; }
  });
  const hasRedirect = !!redirectClientSecret;
  const [redirectCheck, setRedirectCheck] = useState(null); // null | 'checking' | 'done' | 'retry' | 'unverified'

  // A card /finalize attempt left the PI at the surcharged amount; drop it and
  // re-run /setup to mint a fresh BASE-amount PI before another attempt (so a
  // retry or a switch to ACH can't charge the stale surcharged total).
  const resetPaymentIntent = (message) => {
    setPayNotice(message || null);
    setSetupError(null);
    setSetup(null); // re-triggers the setup effect → fresh base PI + remounted form
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetch(`${API_BASE}/pay/statement/${encodeURIComponent(token)}`)
      .then((r) => {
        if (r.status === 404 || r.status === 410) {
          const err = new Error('not found'); err.notFound = true; throw err;
        }
        if (!r.ok) throw new Error('temporary');
        return r.json();
      })
      .then((d) => { if (alive) { setData(d); setLoading(false); } })
      .catch((err) => { if (alive) { setError(err.notFound ? 'notfound' : 'temporary'); setLoading(false); } });
    return () => { alive = false; };
  }, [token, loadAttempt]);

  // Resolve a Stripe redirect return by RETRIEVING the PaymentIntent (its real
  // status is authoritative — the statement's GET status lags the webhook, and a
  // stale return URL must not pin a since-reverted statement on "submitted").
  useEffect(() => {
    if (!data || !hasRedirect || redirectCheck) return;
    let alive = true;
    setRedirectCheck("checking");
    (async () => {
      // Bind the return to THIS statement's CURRENT attempt: the redirect secret's
      // PI must be the statement's active PI. A secret from a since-refunded/
      // cleared old attempt, or one copied onto another statement's URL, won't
      // match — so it falls to `retry` (show the form) instead of faking success.
      const redirectPiId = String(redirectClientSecret).split("_secret_")[0] || null;
      if (!redirectPiId || redirectPiId !== (data.statement?.active_payment_intent_id || null)) {
        if (alive) setRedirectCheck("retry");
        return;
      }
      try {
        const stripe = await getStripe(setup?.publishableKey || data.publishableKey);
        const { paymentIntent, error: piError } = await stripe.retrievePaymentIntent(redirectClientSecret);
        if (!alive) return;
        if (piError) throw piError;
        const st = paymentIntent?.status;
        setRedirectCheck(st === "succeeded" || st === "processing" ? "done" : "retry");
      } catch {
        // Couldn't verify the PI (Stripe.js blocked / offline / stale secret). Do
        // NOT trust the URL param (a bookmarked/tampered return would fake success)
        // and do NOT re-run /setup (risking a double-pay if it really went
        // through) — show an explicit unable-to-verify state instead.
        if (alive) setRedirectCheck("unverified");
      }
    })();
    return () => { alive = false; };
  }, [data, hasRedirect, redirectCheck, redirectClientSecret, setup]);

  // Create the PaymentIntent once we know the statement is payable.
  useEffect(() => {
    if (!data || paid || setup || setupError || setupNotice) return;
    // Wait out a redirect verification; only mint a PI if the redirect didn't
    // actually submit (redirectCheck === 'retry'), or there's no redirect at all.
    if (hasRedirect && redirectCheck !== "retry") return;
    const retryAfterRedirect = hasRedirect && redirectCheck === "retry";
    // On a verified retry, drive /setup off the BACKEND's authority — it resets/
    // mints a base PI, or 409s if the statement is genuinely still processing —
    // rather than the GET's `payable` flag, which can lag a just-reverted
    // statement (the failed-redirect window).
    if (!data.statement?.payable && !retryAfterRedirect) return;
    let alive = true;
    fetch(`${API_BASE}/pay/statement/${encodeURIComponent(token)}/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (!alive) return;
        if (!ok) {
          // RETRY-AFTER-REDIRECT FIRST: on the failed-redirect recovery path the
          // statement row can still be lagging as `processing`, so the backend
          // 409s (now carrying inProgress) before it can reset/mint a PI. The right
          // guidance is "refresh in a moment" — the recovery completes once the
          // webhook lands — NOT the steady-state processing notice below, which
          // would imply nothing to do and then block re-setup until a full reload.
          const staleRetry = retryAfterRedirect
            && (d?.inProgress || /in progress/i.test(d?.error || ""));
          if (staleRetry) {
            setSetupError("We're still updating your statement after your last attempt — please refresh in a moment.");
            return;
          }
          // Benign in-flight states are NOT failures — show calm guidance.
          if (d?.microdepositPending) {
            setMicrodepositDetail(d.microdeposit || {});
            setSetupNotice(statementMicrodepositNotice(d.microdeposit));
            return;
          }
          if (d?.inProgress) {
            setSetupNotice(
              "Your bank (ACH) payment is processing. Bank transfers take a few business days to " +
              "clear, and we'll email your receipt once it settles — there's nothing more you need to do."
            );
            return;
          }
          setSetupError(d?.error || "Could not start the payment.");
          return;
        }
        setSetup(d);
      })
      .catch(() => { if (alive) setSetupError("Could not start the payment."); });
    return () => { alive = false; };
  }, [data, token, paid, setup, setupError, setupNotice, hasRedirect, redirectCheck]);

  const shell = (children) => (
    <WavesShell variant="customer" topBar="solid">
      {/* The one customer page column (audit G-01, DECISIONS 2026-09-11
          "R2a") — replaces the outlier 792px/48px shell so /pay/statement
          matches its siblings. */}
      <CustomerColumn>
        {children}
      </CustomerColumn>
    </WavesShell>
  );

  if (loading) return shell(<BrandCard><p style={{ margin: 0, color: DOC.muted }}>Loading…</p></BrandCard>);

  if (error === 'temporary') {
    // PublicLoadError renders its own card now — the BrandCard it used to sit
    // inside would nest one card in another.
    return shell(<PublicLoadError resource="statement" onRetry={() => setLoadAttempt(a => a + 1)} />);
  }

  if (error === 'notfound' || !data) {
    return shell(
      // contact="none": the affordance here has always been the phone number
      // inside the sentence, not a button pair.
      <PublicStateCard state="not-found" title={<>We couldn&rsquo;t find that statement</>} contact="none">
        The link may have expired or been mistyped. Give us a call and we&rsquo;ll sort it out — <HelpPhoneLink tone="dark" inline />.
      </PublicStateCard>,
    );
  }

  const { statement, billTo, lines } = data;

  // Verifying a redirect return — hold the optimistic state until the PI status
  // is known (so a stale return URL can't briefly flash "submitted").
  if (hasRedirect && (redirectCheck === null || redirectCheck === "checking")) {
    return shell(
      <BrandCard>
        <SerifHeading style={{ marginBottom: SP.sm }}>Confirming your payment…</SerifHeading>
        <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
          One moment while we confirm your payment for statement {statement.number}.
        </p>
      </BrandCard>,
    );
  }

  // Verification of the redirect PI failed — neither claim success (a tampered URL
  // would) nor re-mint a PI (a real submission would double-pay). Tell the AP
  // contact the safe truth and let them refresh.
  if (redirectCheck === "unverified") {
    return shell(
      <BrandCard>
        <SerifHeading style={{ marginBottom: SP.sm }}>We couldn&rsquo;t confirm your payment</SerifHeading>
        <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
          If you just submitted a payment for statement {statement.number}, it may still be going
          through — you&rsquo;ll get a receipt by email, so please don&rsquo;t pay again. Otherwise,
          refresh this page to try again, or call us — <HelpPhoneLink tone="dark" inline />.
        </p>
      </BrandCard>,
    );
  }

  // One "submitted, receipt to follow" terminal state for every success path —
  // an inline confirm (paid), a VERIFIED Stripe redirect return (PI succeeded/
  // processing), or a settled/processing statement. Honest for card (instant) and
  // ACH (days) alike: settlement + the receipt are the webhook's job, so we don't
  // claim "settled" while ACH clears. A `retry` redirect verdict means the PI did
  // NOT go through, so the (lagging) `processing` GET status is ignored in that
  // case — otherwise a failed-ACH return would falsely read as success until the
  // webhook reverts it. A genuinely `paid` statement is always terminal.
  const submitted =
    paid
    || redirectCheck === "done"
    || statement.status === "paid"
    || (redirectCheck !== "retry" && statement.status === "processing");

  if (submitted) {
    return shell(
      <BrandCard>
        <SerifHeading style={{ marginBottom: SP.sm }}>Thank you — your payment is in</SerifHeading>
        <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
          We&rsquo;ve received your payment for statement {statement.number}. A receipt will follow by
          email once it finishes processing. Questions? <HelpPhoneLink tone="dark" inline />.
        </p>
      </BrandCard>,
    );
  }

  // A verified `retry` means the redirect attempt failed; show the form (driven
  // off the backend) even if the GET's `payable` still lags as processing.
  if (!statement.payable && !(hasRedirect && redirectCheck === "retry")) {
    return shell(
      <BrandCard>
        <SerifHeading style={{ marginBottom: SP.sm }}>Nothing to pay right now</SerifHeading>
        <p style={{ margin: 0, fontSize: FS.lead, color: DOC.ink, lineHeight: LH.body }}>
          Statement {statement.number} isn&rsquo;t open for payment. Questions? <HelpPhoneLink tone="dark" inline />.
        </p>
      </BrandCard>,
    );
  }

  const dueLabel = statement.due_date ? fmtDate(statement.due_date) : null;

  return shell(
    <>
      {/* No server-side statement PDF render — Share + Print only. */}
      <DocumentActionBar shareTitle={`Waves statement ${statement.number || ''}`.trim()} />
      {/* Print keeps the statement and drops the payment controls (the Print button prints this page). */}
      <style>{'@media print { .waves-no-print { display: none !important; } }'}</style>
      <BrandCard padding={24}>
      <SerifHeading style={{ marginBottom: 6 }}>Pay statement {statement.number}</SerifHeading>
      <p style={{ margin: "0 0 20px", fontSize: FS.body, color: DOC.muted }}>
        {billTo?.company ? `Billed to ${billTo.company}. ` : ""}
        {statement.terms ? `${termLabel(statement.terms)}. ` : ""}
        {dueLabel ? `Due ${dueLabel}.` : ""}
      </p>

      <div style={{ marginBottom: SP.lg }}>
        {(lines || []).map((l, i) => (
          <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: SP.sm, padding: "6px 0", borderBottom: `1px solid ${DOC.border}`, fontSize: FS.body, color: DOC.ink }}>
            <span style={{ minWidth: 0 }}>
              {fmtDate(l.service_date)} · {l.service_type || "Service"}
              {l.service_address ? ` · ${l.service_address}` : ""}
            </span>
            <span style={{ flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{fmtCurrency(l.total)}</span>
          </div>
        ))}
      </div>

      <div style={{ marginBottom: SP.lg }}>
        <SummaryRow label="Subtotal" value={fmtCurrency(statement.subtotal)} />
        {Number(statement.tax_amount) > 0 && <SummaryRow label="Tax" value={fmtCurrency(statement.tax_amount)} />}
        <div style={{ borderTop: `1px solid ${DOC.border}`, marginTop: 6, paddingTop: 6 }}>
          <SummaryRow label="Amount due" value={fmtCurrency(statement.total)} strong />
        </div>
      </div>

      <div className="waves-no-print">
      {payNotice && (
        <p style={{ fontSize: FS.body, color: DOC.danger, marginBottom: SP.sm, lineHeight: LH.body }}>{payNotice}</p>
      )}
      {setupNotice ? (
        <>
          {microdepositDetail ? (
            <>
              <p style={{ margin: 0, fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body }}>
                {setupNotice}
              </p>
              <p style={{ margin: 0, marginTop: SP.sm, fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body }}>
                Stripe also emailed you a verification link. Until then there&rsquo;s nothing to
                re-enter here. Questions? Give us a call — <HelpPhoneLink tone="dark" inline />.
              </p>
            </>
          ) : (
            <p style={{ fontSize: FS.bodyLg, color: DOC.ink, lineHeight: LH.body }}>
              {setupNotice} Questions? Give us a call — <HelpPhoneLink tone="dark" inline />.
            </p>
          )}
          {microdepositDetail && microdepositGuidance(microdepositDetail).verifyUrl ? (
            <BrandButton
              variant="primary"
              fullWidth
              style={{ marginTop: SP.xl }}
              onClick={() => window.open(microdepositGuidance(microdepositDetail).verifyUrl, "_blank", "noopener")}
            >
              Verify my bank account
            </BrandButton>
          ) : null}
        </>
      ) : setupError ? (
        <p style={{ fontSize: FS.bodyLg, color: DOC.danger, lineHeight: LH.body }}>
          {setupError} Please refresh, or call us — <HelpPhoneLink tone="dark" inline />.
        </p>
      ) : !setup ? (
        <p style={{ fontSize: FS.body, color: DOC.muted }}>Preparing secure payment…</p>
      ) : (
        <StatementPaymentForm
          token={token}
          publishableKey={setup.publishableKey || data.publishableKey}
          clientSecret={setup.clientSecret}
          paymentIntentId={setup.paymentIntentId}
          baseAmount={setup.baseAmount ?? statement.total}
          surchargeRateBps={data.surchargeRateBps}
          billingName={billTo?.company || null}
          billingEmail={billTo?.ap_email || null}
          onSuccess={() => setPaid(true)}
          onBankVerificationPending={(vwm) => {
            const detail = microdepositDetailFromNextAction(vwm);
            setMicrodepositDetail(detail);
            setSetupNotice(statementMicrodepositNotice(detail));
          }}
          onFinalizeFailed={resetPaymentIntent}
        />
      )}

      </div>

      <p style={{ marginTop: SP.lg, fontSize: FS.body, color: DOC.muted, lineHeight: LH.body }}>
        Questions about this statement? <HelpPhoneLink tone="dark" inline /> or reply to the email it came from.
      </p>
      </BrandCard>
    </>,
  );
}

function termLabel(v) {
  return { net15: "Net 15", net30: "Net 30", net60: "Net 60", due_on_receipt: "Due on receipt" }[v] || v;
}
