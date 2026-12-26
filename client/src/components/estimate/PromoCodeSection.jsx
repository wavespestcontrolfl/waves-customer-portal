/**
 * The promo code link and field on the customer estimate page (GATE_ESTIMATE_PROMO_CODE,
 * owner 2026-11-18). Renders only from /data's `promoCode` block, which the
 * server sends while the estimate can still be accepted (the field) and once
 * a code is on it (the note).
 *
 * A valid code is a one-time account credit posted when the estimate is
 * accepted; the price on the page never changes. The amount shown is the
 * server's, never typed here.
 *
 * With GATE_ESTIMATE_REFERRAL_CODE the same field takes a referrer's code:
 * the block then carries `acceptsReferral` (and `acceptsPromo: false` when
 * only a referral code can be entered), and a saved referral code comes back
 * as `applied: { code, referral: true, note }`, the note written by the
 * server from the live referral program.
 *
 * Props:
 *   promoCode  — { canEnter, applied: { code, creditAmount, credited } | null }
 *   submitCode — async (code) => { ok, promoCode } | { ok: false, error }
 *                (the page owns the endpoint)
 *   staffView  — true: the field is inert (staff never enter a customer's code)
 *   nextStep   — optional { label, onClick } for open estimates so the applied
 *                confirmation card gives one clear tap to the next step
 *                (owner 2026-11-29: confetti + one-tap next-step button, no forced scroll)
 */
import { useEffect, useRef, useState } from 'react';
import { fireGlassConfetti } from '../../glass/glass-engine';
import { fmtMoney } from '../../lib/money';
import { estimateCard } from './cardStyles';
import { W } from './tokens';

const REFUSALS = {
  invalid_code: 'That code isn’t valid for this estimate.',
  code_already_entered: 'This estimate already has a code.',
  discount_already_applied: 'This estimate already includes a discount, so a promo code can’t be added.',
};
const openLink = {
  background: 'none', border: 0, minHeight: 44, padding: '0 12px', fontFamily: 'inherit',
  fontSize: 16, fontWeight: 600, color: W.blueDeeper, textDecoration: 'underline',
  textUnderlineOffset: 3, cursor: 'pointer',
};
const FALLBACK = 'That didn’t go through. Please try again.';

const heading = { fontSize: 20, fontWeight: 700, color: W.blueDeeper, margin: '0 0 8px' };
const body = { fontSize: 16, lineHeight: 1.5, color: W.textBody, margin: 0 };
const appliedBadge = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 24,
  height: 24,
  borderRadius: '50%',
  background: W.green,
  color: W.white,
  flexShrink: 0,
};
const nextStepButton = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  marginTop: 14,
  minHeight: 44,
  padding: '0 18px',
  border: 'none',
  borderRadius: 10,
  background: W.navyDeep,
  color: W.white,
  fontSize: 16,
  fontWeight: 600,
  cursor: 'pointer',
  transition: 'transform 160ms cubic-bezier(0.23, 1, 0.32, 1)',
};

// The note for a code already on the estimate. A referral code's wording is
// the server's, from the live program; a promo code's amount is the server's.
function appliedCopy(applied) {
  if (applied.referral) return { title: `Referral code ${applied.code}`, text: applied.note };
  const amount = fmtMoney(applied.creditAmount);
  return {
    title: `Promo code ${applied.code}`,
    text: applied.credited
      ? `A ${amount} credit was added to your account.`
      : `We’ll add a ${amount} credit to your account when you accept this estimate.`,
  };
}

function codeKindLabel(view) {
  if (!view.acceptsReferral) return 'Promo code';
  return view.acceptsPromo === false ? 'Referral code' : 'Promo or referral code';
}

function blurActiveElement() {
  if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

function confettiOriginFor(element) {
  const rect = element?.getBoundingClientRect?.();
  const vw = typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0;
  const vh = typeof window !== 'undefined' ? Number(window.innerHeight) || 0 : 0;
  const hasRect = rect && (rect.width > 0 || rect.height > 0);
  const rawX = hasRect ? rect.left + rect.width / 2 : vw / 2;
  const rawY = hasRect ? rect.top + Math.min(rect.height / 2, 48) : vh * 0.35;
  const cx = vw > 0 ? Math.max(24, Math.min(vw - 24, rawX)) : rawX;
  const cy = vh > 0 ? Math.max(24, Math.min(vh - 24, rawY)) : rawY;
  return { cx, cy };
}

function AppliedPromoCard({ applied, cardRef, nextStep, staffView }) {
  const { title, text } = appliedCopy(applied);
  const showNextStep = Boolean(nextStep && typeof nextStep.onClick === 'function' && nextStep.label && !staffView);
  return (
    <section
      ref={cardRef}
      data-section="promo-code"
      data-promo-applied="true"
      style={estimateCard({ background: W.successWash, border: `1px solid ${W.green}` })}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <span aria-hidden="true" style={appliedBadge}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
        <h2 style={{ ...heading, margin: 0, color: W.green }}>{title}</h2>
      </div>
      <p role="status" aria-live="polite" style={body}>{text}</p>
      {showNextStep ? (
        <button type="button" onClick={nextStep.onClick} style={nextStepButton}>
          <span>{nextStep.label}</span>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path d="M8 3v10m0 0l-4-4m4 4l4-4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      ) : null}
    </section>
  );
}

// A link until the customer taps it, then the code field.
function PromoCodeForm({ kind, submitCode, staffView, cardRef, onAccepted }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const onSubmit = async (event) => {
    event.preventDefault();
    const typed = code.trim();
    if (!typed || busy || staffView) return;
    setBusy(true);
    setError('');
    try {
      const result = await submitCode(typed);
      if (result?.ok && result.promoCode) {
        blurActiveElement();
        onAccepted(result.promoCode);
      } else {
        setError(REFUSALS[result?.error] || FALLBACK);
      }
    } catch {
      setError(FALLBACK);
    } finally {
      setBusy(false);
    }
  };

  // Apply does nothing while a request runs, in a staff preview, or with no text.
  const idle = busy || staffView || !code.trim();
  if (!open) {
    return (
      <div data-section="promo-code" style={{ textAlign: 'center', marginBottom: 16 }}>
        <button type="button" onClick={() => setOpen(true)} style={openLink}>Add a {kind.toLowerCase()}</button>
      </div>
    );
  }

  return (
    <section ref={cardRef} data-section="promo-code" style={estimateCard()}>
      <h2 style={heading}>{kind}</h2>
      <form onSubmit={onSubmit} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        <input
          type="text"
          name="promoCode"
          aria-label={kind}
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={50}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          disabled={busy || staffView}
          style={{
            flex: '1 1 180px', minWidth: 0, minHeight: 48, padding: '0 14px', boxSizing: 'border-box',
            fontSize: 16, color: W.navy, background: W.white,
            border: `1px solid ${W.border}`, borderRadius: 10,
          }}
        />
        <button
          type="submit"
          disabled={idle}
          style={{
            minHeight: 48, padding: '0 20px', border: 'none', borderRadius: 10,
            background: W.navyDeep, color: W.white, fontSize: 16, fontWeight: 600,
            cursor: idle ? 'default' : 'pointer',
            opacity: idle ? 0.6 : 1,
          }}
        >
          {busy ? 'Checking…' : 'Apply'}
        </button>
      </form>
      {staffView ? <p style={{ ...body, fontSize: 14, marginTop: 8 }}>Staff view. Customers enter their code here.</p> : null}
      {error ? <p role="alert" style={{ ...body, fontSize: 14, marginTop: 8, color: W.red }}>{error}</p> : null}
    </section>
  );
}

export default function PromoCodeSection({ promoCode, submitCode, staffView = false, nextStep = null }) {
  const [view, setView] = useState(promoCode || null);
  const [justApplied, setJustApplied] = useState(false);
  const cardRef = useRef(null);

  // Fire Waves's existing celebration burst once after a fresh in-session apply
  // (never on page reload or an already-applied estimate). Isolated: visual only.
  useEffect(() => {
    if (!justApplied || !view?.applied) return undefined;
    const trigger = () => {
      try {
        const { cx, cy } = confettiOriginFor(cardRef.current);
        fireGlassConfetti(cx, cy);
      } catch { /* visual only */ }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const frame = window.requestAnimationFrame(trigger);
      return () => window.cancelAnimationFrame(frame);
    }
    trigger();
    return undefined;
  }, [justApplied, view?.applied?.code]);

  if (!view) return null;
  if (view.applied) {
    return <AppliedPromoCard applied={view.applied} cardRef={cardRef} nextStep={nextStep} staffView={staffView} />;
  }
  if (!view.canEnter) return null;

  return (
    <PromoCodeForm
      kind={codeKindLabel(view)}
      submitCode={submitCode}
      staffView={staffView}
      cardRef={cardRef}
      onAccepted={(promoCode) => {
        if (promoCode.applied) setJustApplied(true);
        setView(promoCode);
      }}
    />
  );
}
