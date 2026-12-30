// Customer-facing newsletter signup form. Drop-in for the footer
// (BrandFooter) and any in-page placement (PortalPage Learn tab).
//
// Posts to the public POST /api/public/newsletter/subscribe — no auth.
// Honeypot field ('company') guards against the laziest spam bots; the
// route is also covered by the app-level express-rate-limit.
//
// Variant matches BrandFooter's `variant` prop:
//   'light' (default) — used on white / sand surfaces
//   'dark'            — used on navy / blue hero surfaces
//
// `source` is recorded against the subscriber row so the admin can
// segment by where the signup came from (footer / learn / etc.).
//
// Prior states the form can land in:
//   idle       — initial
//   loading    — POST in flight
//   pending    — server queued a confirmation email (double-opt-in)
//   resent     — confirmation email re-fired for an already-pending row
//   already    — server reported alreadySubscribed (already-active row)
//   error      — bad email or network/server failure
//
// Note: the success/resubbed states from the legacy single-opt-in flow
// are gone — the public path now requires double-opt-in, so the form
// can never land at status='active' directly. 'already' still happens
// for grandfathered rows that confirmed under the old flow.

import { useRef, useState } from 'react';
import { COLORS as B, FONTS } from '../theme-brand';
import { noClearAnswer } from '../lib/noClearAnswer';
import { useTurnstile } from '../lib/useTurnstile';
import TurnstileWidget from './TurnstileWidget';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// With no clear answer the signup may have been saved, so that message does not say it failed.
const signupFailure = (res) => (noClearAnswer(res)
  ? 'Something went wrong. Please try again in a moment.'
  : "We couldn't sign you up. Please try again in a moment.");

const LOCKED_STATES = new Set(['pending', 'resent', 'already']);

const STATUS_MESSAGES = {
  pending: 'Almost there — check your inbox for a confirmation email.',
  resent: 'We re-sent the confirmation. Check your inbox (and spam folder).',
  already: "You're already on the list — thanks for sticking with us.",
};

const PALETTES = {
  dark: {
    heading: '#fff',
    blurb: 'rgba(255,255,255,0.78)',
    fieldBg: 'rgba(255,255,255,0.95)',
    fieldBorder: 'transparent',
    success: B.yellow,
    error: '#FFB4B4',
    buttonBg: B.wavesBlue,
  },
  light: {
    heading: B.glassNavy,
    blurb: B.slate600,
    fieldBg: '#fff',
    fieldBorder: B.grayLight,
    success: B.green,
    error: B.red,
    buttonBg: B.glassNavy,
  },
};

async function postNewsletterSignup({ email, source, turnstileToken }) {
  const res = await fetch(`${API_BASE}/public/newsletter/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      source,
      ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: res.status === 403
        ? 'Verification failed. Please try again.'
        : signupFailure(res),
    };
  }
  const nextState = data.alreadySubscribed ? 'already' : (data.resent ? 'resent' : 'pending');
  return { ok: true, nextState };
}

function NewsletterHeader({ heading, blurb, compact, palette }) {
  return (
    <>
      {heading && (
        <div style={{ fontFamily: FONTS.heading, fontSize: compact ? 14 : 16, fontWeight: 700, color: palette.heading, marginBottom: 6, letterSpacing: 0 }}>
          {heading}
        </div>
      )}
      {blurb && !compact && (
        <div style={{ fontFamily: FONTS.body, fontSize: 14, color: palette.blurb, lineHeight: 1.5, marginBottom: 12 }}>
          {blurb}
        </div>
      )}
    </>
  );
}

function NewsletterNotice({ state, error, palette }) {
  const isError = state === 'error';
  const text = isError ? error : STATUS_MESSAGES[state];
  if (!text) return null;
  return (
    <div role={isError ? 'alert' : 'status'} aria-live="polite" style={{ marginTop: 10, fontSize: 14, fontFamily: FONTS.body, color: isError ? palette.error : palette.success }}>
      {text}
    </div>
  );
}

export default function NewsletterSignup({
  variant = 'light', source = 'public_form', compact = false,
  heading = 'Get the Waves newsletter',
  blurb = 'Local SWFL events, seasonal pest tips, and the occasional deal — straight from the truck.',
}) {
  const [email, setEmail] = useState('');
  const [company, setCompany] = useState(''); // honeypot
  const [state, setState] = useState('idle');
  const [error, setError] = useState('');
  const loadFailedRef = useRef(false);
  const turnstile = useTurnstile();

  const onDark = variant === 'dark';
  const palette = onDark ? PALETTES.dark : PALETTES.light;
  const locked = LOCKED_STATES.has(state);
  const busyOrLocked = state === 'loading' || locked;

  const submit = async (e) => {
    e.preventDefault();
    if (busyOrLocked) return;
    setError('');
    if (company.trim()) { setState('pending'); return; }
    const trimmed = email.trim();
    if (!EMAIL_RE.test(trimmed)) {
      setError('Enter a valid email address.');
      setState('error');
      return;
    }
    setState('loading');
    if (loadFailedRef.current) { loadFailedRef.current = false; turnstile.reset(); }
    let turnstileToken = '';
    try {
      turnstileToken = await turnstile.getToken(5000);
      const outcome = await postNewsletterSignup({ email: trimmed, source, turnstileToken });
      if (!outcome.ok) {
        if (turnstileToken) turnstile.reset();
        setError(!turnstileToken && outcome.status === 403
          ? 'Please complete the verification check and try again.'
          : outcome.error);
        setState('error');
        return;
      }
      setState(outcome.nextState);
    } catch {
      if (turnstileToken) turnstile.reset();
      setError(signupFailure());
      setState('error');
    }
  };

  return (
    <div style={{ textAlign: 'center', maxWidth: compact ? 480 : 560, margin: '0 auto', padding: compact ? '4px 0' : '8px 0' }}>
      <NewsletterHeader heading={heading} blurb={blurb} compact={compact} palette={palette} />
      <form onSubmit={submit} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center', alignItems: 'stretch' }}>
        <label style={{ display: 'none' }} aria-hidden="true">
          Company
          <input id={`newsletter-company-${source}`} name="company" type="text" tabIndex={-1} autoComplete="off" value={company} onChange={(e) => setCompany(e.target.value)} />
        </label>
        <input
          id={`newsletter-email-${source}`} name="email" type="email" required autoComplete="email" inputMode="email"
          placeholder="you@example.com" aria-label="Email address" value={email} onChange={(e) => setEmail(e.target.value)} disabled={busyOrLocked}
          style={{ flex: '1 1 240px', minWidth: 0, height: 44, padding: '0 14px', fontFamily: FONTS.body, fontSize: 16, color: B.navy, background: palette.fieldBg, border: `1px solid ${palette.fieldBorder}`, borderRadius: 10, outline: 'none' }}
        />
        <button
          type="submit" disabled={busyOrLocked} data-glass-accent=""
          style={{ minHeight: 44, padding: '0 20px', borderRadius: 8, border: `1px solid ${palette.buttonBg}`, background: palette.buttonBg, color: '#fff', fontFamily: FONTS.ui, fontWeight: 700, fontSize: 14, letterSpacing: 0, cursor: busyOrLocked ? 'default' : 'pointer', opacity: busyOrLocked ? 0.7 : 1, whiteSpace: 'nowrap', transition: 'opacity 150ms ease-out' }}
        >
          {state === 'loading' ? 'Subscribing…' : 'Subscribe'}
        </button>
      </form>
      <TurnstileWidget
        key={turnstile.nonce} onToken={turnstile.onToken} theme={onDark ? 'dark' : 'light'}
        onLoadError={() => { loadFailedRef.current = true; }} onReady={() => { loadFailedRef.current = false; }}
        style={{ display: 'flex', justifyContent: 'center' }}
      />
      <NewsletterNotice state={state} error={error} palette={palette} />
    </div>
  );
}
