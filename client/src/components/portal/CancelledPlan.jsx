import { useEffect, useRef, useState } from 'react';
import api from '../../utils/api';
import useOptionalNavigate, { handleSpaAnchorClick, navigateSpaOrFallback } from '../../hooks/useOptionalNavigate';
import { formatETDateOnly } from '../../lib/timezone';
import { COLORS as B, FONTS } from '../../theme-brand';
import { WAVES_PHONE_DISPLAY, WAVES_PHONE_TEL } from '../../theme-customer';

// =========================================================================
// CANCELLED STATE (C4) — what a cancelled customer sees in the portal.
//
//   CancelledBanner     top-of-portal strip: cancelled as of {date}; reports
//                       and open balance stay reachable.
//   CancelledPlanPanel  the Plan tab in its cancelled state: no live plan
//                       cards, one "Restart my plan" action.
//
// Restart is customer-initiated only. The server mints a NORMAL estimate at
// today's price (POST /requests/restart-plan) and this panel hands the
// customer to it — review + approval happen on the estimate page through the
// existing accept path. Nothing here promises an old rate back.
// =========================================================================

const fmtDate = (value) => formatETDateOnly(value, { month: 'long', day: 'numeric', year: 'numeric' });
const assignUrl = (url) => window.location.assign(url);
const resolvePlanNavigator = (navigate, routerNavigate) => navigate || ((url) => navigateSpaOrFallback(routerNavigate, url, assignUrl));
// Give the "ready" state a beat on screen before the hand-off so the
// customer sees where they are going; the explicit link covers a blocked
// navigation.
const HANDOFF_DELAY_MS = 1500;

export function cancelledCopy(cancelledAt) {
  const when = cancelledAt ? fmtDate(cancelledAt) : null;
  return `Your plan is cancelled${when ? ` as of ${when}` : ''}. You can still see your reports and pay any open balance here.`;
}

// My Plan says the same thing in its own card, so the banner stays off there.
export function CancelledBanner({ cancelledAt, onOpenBilling, tab }) {
  if (tab === 'plan') return null;
  return (
    <div role="status" data-glass="card" style={{
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12,
      padding: '14px 16px', marginBottom: 12, borderRadius: 12,
      background: B.white, border: '1px solid #E7E2D7',
      color: B.glassNavy, fontFamily: FONTS.body, fontSize: 16, lineHeight: 1.45,
    }}>
      <span style={{ minWidth: 0, flex: '1 1 320px' }}>{cancelledCopy(cancelledAt)}</span>
      {onOpenBilling && (
        <button type="button" onClick={onOpenBilling} style={{
          border: '1px solid #D8D0C0', borderRadius: 10, background: '#fff', color: B.glassNavy,
          fontFamily: FONTS.body, fontSize: 14, fontWeight: 700, padding: '9px 14px', minHeight: 40, cursor: 'pointer',
        }}>
          Go to Billing
        </button>
      )}
    </div>
  );
}

export default function CancelledPlanPanel({ customer, compact, styles, navigate }) {
  const { card, muted, subtle, primaryButton, secondaryButton } = styles;
  const goTo = resolvePlanNavigator(navigate, useOptionalNavigate());
  // idle → busy → ready | unavailable | error
  const [state, setState] = useState('idle');
  const [handoff, setHandoff] = useState(null);
  const [message, setMessage] = useState('');
  const timerRef = useRef(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const restart = async () => {
    if (state === 'busy') return;
    setState('busy');
    setMessage('');
    try {
      const result = await api.restartPlan();
      if (!result || !result.url) throw new Error('No estimate was returned.');
      setHandoff(result.url);
      setState('ready');
      timerRef.current = setTimeout(() => goTo(result.url), HANDOFF_DELAY_MS);
    } catch (err) {
      // 409 = the server could not build a restart estimate for this account
      // (nothing to restart, or the property cannot be priced online) — the
      // office finishes it by hand. 404 = the lane is dark.
      // 409 busy = every mint slot was taken for a moment (restart.js
      // mintTransaction). Nothing is wrong with the account and nothing was
      // made, so the button stays and the next tap works (#8256 pre-push r5).
      if ((err?.status === 409 && err?.code !== 'busy') || err?.status === 404) {
        setMessage(err?.status === 409 && err?.message ? err.message : 'Online restart is not available for this account yet.');
        setState('unavailable');
        return;
      }
      setMessage(err?.message || 'We could not start that just now. Please try again.');
      setState('error');
    }
  };

  const cancelledAt = customer?.cancelledAt || null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <h1 style={{
          margin: '0 0 8px', color: B.glassNavy, fontFamily: FONTS.heading,
          fontSize: compact ? 28 : 34, lineHeight: 1.1, letterSpacing: 0,
        }}>
          Your plan is cancelled
        </h1>
        <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.55 }}>
          {/* Qualified on purpose (codex GH r5 P2): a partly processed
              cancellation can leave an in-progress visit, and a late
              completion can still bill, so this never says both are empty. */}
          {cancelledAt && `It ended on ${fmtDate(cancelledAt)}. `}
          Recurring visits and plan billing have stopped. Your reports, past visits and anything still open stay here.
        </div>
      </section>

      <section data-glass="card" style={{ ...card, padding: compact ? 20 : 28 }}>
        <h2 style={{ margin: '0 0 6px', color: B.glassNavy, fontSize: 20, fontWeight: 700 }}>
          Ready to come back?
        </h2>
        <div style={{ fontSize: 16, color: B.grayDark, lineHeight: 1.55 }}>
          We price your services at today&rsquo;s rates for your property and show you the estimate first.
          Nothing restarts until you review and approve it.
        </div>

        {state === 'ready' ? (
          <div role="status" style={{ marginTop: 16, padding: 16, borderRadius: 10, background: subtle, border: '1px solid #E7E2D7' }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>Your estimate is ready.</div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted }}>Opening it now. If it does not open, use the button below.</div>
            <a data-glass-accent="" data-glass-size="primary" href={handoff} onClick={handleSpaAnchorClick(goTo, handoff)} style={{ ...primaryButton, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none', marginTop: 12 }}>
              Review and approve my estimate
            </a>
          </div>
        ) : state === 'unavailable' ? (
          <div role="status" style={{ marginTop: 16, padding: 16, borderRadius: 10, background: subtle, border: '1px solid #E7E2D7' }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: B.glassNavy }}>We will price this one by hand.</div>
            <div style={{ marginTop: 4, fontSize: 14, color: muted, lineHeight: 1.5 }}>{message}</div>
            <a href={`tel:${WAVES_PHONE_TEL}`} style={{ ...secondaryButton, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none', marginTop: 12 }}>
              Call or text {WAVES_PHONE_DISPLAY}
            </a>
          </div>
        ) : (
          <div style={{ marginTop: 16, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <button data-glass-accent="" data-glass-size="primary" type="button" onClick={restart} disabled={state === 'busy'} style={{ ...primaryButton, opacity: state === 'busy' ? 0.7 : 1 }}>
              {state === 'busy' ? 'Building your estimate' : 'Restart my plan'}
            </button>
            {state === 'error' && (
              <span role="alert" style={{ fontSize: 14, color: B.red }}>{message}</span>
            )}
          </div>
        )}
        <div style={{ marginTop: 14, fontSize: 14, color: muted, lineHeight: 1.5 }}>
          Questions first? Call or text {WAVES_PHONE_DISPLAY}.
        </div>
      </section>
    </div>
  );
}
